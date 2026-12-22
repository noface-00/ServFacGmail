import { google, Auth } from 'googleapis';
import { prisma } from './prisma.js';
import { encrypt, decrypt } from './crypto.util.js';
import { signState, verifyState } from './oauth-state.js';

const REVOKE_TIMEOUT_MS = 10_000;
const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];

export class AccountNotFoundError extends Error {
  constructor(email: string) {
    super(`No GmailAccount found for email: ${email}`);
    this.name = 'AccountNotFoundError';
  }
}

export class InvalidOAuthStateError extends Error {
  constructor() {
    super('OAuth state is missing, invalid or expired');
    this.name = 'InvalidOAuthStateError';
  }
}

export interface AccountSummary {
  email: string;
  connectedAt: Date;
  updatedAt: Date;
}

export class AccountsService {
  private newOAuthClient(): Auth.OAuth2Client {
    return new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      process.env.GOOGLE_REDIRECT_URI,
    );
  }

  public getAuthUrl(): string {
    return this.newOAuthClient().generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: SCOPES,
      state: signState(),
    });
  }

  public async handleCallback(code: string, state: string | undefined): Promise<string> {
    if (!verifyState(state)) {
      throw new InvalidOAuthStateError();
    }

    const oauth2Client = this.newOAuthClient();
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const profile = await gmail.users.getProfile({ userId: 'me' });
    const email = profile.data.emailAddress?.toLowerCase();
    if (!email) {
      throw new Error('Could not determine the Gmail account email from the OAuth profile');
    }

    const existing = await prisma.gmailAccount.findUnique({ where: { email } });
    if (!tokens.refresh_token && !existing) {
      throw new Error(
        `Google did not return a refresh_token for ${email}. Revoke access at ` +
          `https://myaccount.google.com/permissions and try connecting again.`,
      );
    }

    const data = {
      accessTokenEnc: encrypt(tokens.access_token!),
      accessTokenExpiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
      scope: tokens.scope,
    };
    if (tokens.refresh_token) {
      const withRefresh = { ...data, refreshTokenEnc: encrypt(tokens.refresh_token) };
      await prisma.gmailAccount.upsert({ where: { email }, create: { email, ...withRefresh }, update: withRefresh });
    } else {
      // Reconnection without a new refresh token: keep the stored one (upsert would require it).
      await prisma.gmailAccount.update({ where: { email }, data });
    }

    return email;
  }

  public async listAccounts(): Promise<AccountSummary[]> {
    const accounts = await prisma.gmailAccount.findMany({
      select: { email: true, createdAt: true, updatedAt: true },
      orderBy: { email: 'asc' },
    });
    return accounts.map((a) => ({ email: a.email, connectedAt: a.createdAt, updatedAt: a.updatedAt }));
  }

  /**
   * Removes every access to the account: Google's permission, the stored tokens and invoices, and
   * the account from the API keys. Google failing does not keep the local data: it is reported.
   */
  public async deleteAccount(email: string): Promise<{ googleRevoked: boolean }> {
    email = email.trim().toLowerCase();
    const account = await prisma.gmailAccount.findUnique({ where: { email } });
    if (!account) throw new AccountNotFoundError(email);

    const googleRevoked = await this.revokeAtGoogle(account.refreshTokenEnc);
    try {
      await prisma.$transaction([
        // A key left without accounts is revoked, because an empty list means "all accounts".
        // One statement, so two accounts disconnected at once cannot overwrite each other.
        prisma.$executeRaw`
          UPDATE "ApiKey" SET
            "allowedAccounts" = ARRAY(SELECT a FROM unnest("allowedAccounts") AS a WHERE lower(a) <> ${email}),
            "revokedAt" = CASE
              WHEN EXISTS (SELECT 1 FROM unnest("allowedAccounts") AS a WHERE lower(a) <> ${email}) THEN "revokedAt"
              ELSE COALESCE("revokedAt", now() AT TIME ZONE 'UTC')
            END
          WHERE EXISTS (SELECT 1 FROM unnest("allowedAccounts") AS a WHERE lower(a) = ${email})`,
        prisma.gmailAccount.delete({ where: { email, refreshTokenEnc: account.refreshTokenEnc } }),
      ]);
      return { googleRevoked };
    } catch (error: any) {
      // P2025 = deleted or reconnected meanwhile (nothing was changed): start over with the current
      // token. Anything else (DB down, timeout) must surface as a 500.
      if (error?.code === 'P2025') return this.deleteAccount(email);
      throw error;
    }
  }

  /** False when Google could not confirm that the permission was removed. */
  private async revokeAtGoogle(refreshTokenEnc: string): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Google revoke timed out')), REVOKE_TIMEOUT_MS);
      });
      await Promise.race([this.newOAuthClient().revokeToken(decrypt(refreshTokenEnc)), timeout]);
      return true;
    } catch (error: any) {
      // The user already removed the permission, or it expired.
      if (error?.response?.data?.error === 'invalid_token') return true;
      // Log only the status: the error object carries the request URL, which contains the token.
      console.error('Failed to revoke the Google permission:', error?.response?.status ?? error?.code ?? error?.name);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  public async getAuthorizedClient(email: string): Promise<Auth.OAuth2Client> {
    email = email.trim().toLowerCase(); // Google stores addresses lowercase
    const account = await prisma.gmailAccount.findUnique({ where: { email } });
    if (!account) {
      throw new AccountNotFoundError(email);
    }

    const oauth2Client = this.newOAuthClient();
    oauth2Client.setCredentials({
      access_token: decrypt(account.accessTokenEnc),
      refresh_token: decrypt(account.refreshTokenEnc),
      expiry_date: account.accessTokenExpiresAt?.getTime(),
    });

    // Only while the account still has this client's refresh token: a scan that started before a
    // reconnection must not overwrite the new credentials. Chained, because a rotation changes it.
    let currentRefreshTokenEnc = account.refreshTokenEnc;
    let saving: Promise<void> = Promise.resolve();
    oauth2Client.on('tokens', (emitted) => {
      const tokens = { ...emitted }; // the library modifies the object after emitting it
      saving = saving.then(async () => {
        const refreshTokenEnc = tokens.refresh_token ? encrypt(tokens.refresh_token) : currentRefreshTokenEnc;
        const { count } = await prisma.gmailAccount.updateMany({
          where: { email, refreshTokenEnc: currentRefreshTokenEnc },
          data: {
            refreshTokenEnc,
            ...(tokens.access_token ? { accessTokenEnc: encrypt(tokens.access_token) } : {}),
            ...(tokens.expiry_date ? { accessTokenExpiresAt: new Date(tokens.expiry_date) } : {}),
          },
        });
        if (count > 0) currentRefreshTokenEnc = refreshTokenEnc;
      }).catch((err) => console.error(`Failed to persist refreshed token for ${email}:`, err));
    });

    return oauth2Client;
  }
}
