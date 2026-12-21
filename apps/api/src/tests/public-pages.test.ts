import request from 'supertest';
import app from '../index.js';

// Google's OAuth verification needs a public home page, privacy policy and terms on the app domain.
describe('public pages', () => {
  test.each([
    ['/', 'FactMail'],
    ['/privacidad', 'Limited Use'],
    ['/terminos', 'Términos y condiciones de FactMail'],
  ])('%s is served as HTML without an API key', async (url, expected) => {
    const response = await request(app).get(url);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/html/);
    expect(response.text).toContain(expected);
    // Rate limited per IP like the rest of the API (globalLimiter's draft-7 header).
    expect(response.headers['ratelimit']).toBeDefined();
  });

  test('the home page links to the privacy policy and the terms', async () => {
    const { text } = await request(app).get('/');
    expect(text).toContain('href="/privacidad"');
    expect(text).toContain('href="/terminos"');
  });
});
