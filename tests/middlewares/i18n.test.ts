import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { i18nMiddleware } from '../../src/middlewares/i18n.js';
import { missingCredentialError } from '../../src/services/credentialBindingService.js';
import { initI18n } from '../../src/utils/i18n.js';

beforeAll(async () => {
  await initI18n();
});

test('keeps the request language available to credential errors', async () => {
  const message = await new Promise<string>((resolve, reject) => {
    const req = {
      headers: { 'accept-language': 'zh-CN,zh;q=0.9' },
      query: {},
    } as unknown as Request;
    i18nMiddleware(req, {} as Response, () => {
      try {
        resolve(missingCredentialError('amap').message);
      } catch (error) {
        reject(error);
      }
    });
  });
  expect(message).toBe('服务器“amap”需要个人凭据。请在控制台 → 凭据中绑定所有必需字段。');
});

const runMiddleware = (query: Record<string, unknown>, headers: Record<string, string> = {}) => {
  const req = { headers, query } as unknown as Request;
  const next = jest.fn();
  i18nMiddleware(req, {} as Response, next);
  return { language: (req as any).language as string, next };
};

test.each([
  ['repeated', { lang: ['fr', 'en'] }],
  ['nested', { lang: { code: 'fr' } }],
])('ignores a %s lang query parameter instead of throwing', (_kind, query) => {
  const { language, next } = runMiddleware(query, { 'accept-language': 'zh-CN,zh;q=0.9' });
  expect(next).toHaveBeenCalledTimes(1);
  expect(language).toBe('zh');
});

test('still uses a single lang query parameter', () => {
  const { language } = runMiddleware({ lang: 'zh' });
  expect(language).toBe('zh');
});

describe('lang query parameter over HTTP', () => {
  const app = express();
  app.use(i18nMiddleware);
  app.get('/probe', (req, res) => {
    res.json({ language: (req as any).language });
  });

  test.each([
    ['repeated', '/probe?lang=fr&lang=en'],
    ['nested', '/probe?lang[code]=fr'],
  ])('answers a request with a %s lang query parameter', async (_kind, url) => {
    const res = await request(app).get(url).set('Accept-Language', 'zh-CN,zh;q=0.9');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ language: 'zh' });
  });
});

test('resolves regional Russian and interpolates translated messages', () => {
  const req = {
    headers: { 'accept-language': 'ru-RU,ru;q=0.9' },
    query: {},
  } as unknown as Request & { language: string; t: (key: string, options?: object) => string };

  const next = jest.fn();
  i18nMiddleware(req, {} as Response, next);

  expect(next).toHaveBeenCalledTimes(1);
  expect(req.language).toBe('ru');
  expect(req.t('errors.serverUpdate', { serverName: 'example' })).toBe(
    'Не удалось изменить сервер example. Проверьте состояние сервера',
  );
  expect(req.t('api.errors.serverNotFound')).toBe('Сервер не найден');
});

test('resolves the Brazilian Portuguese catalog from a lowercase language header', () => {
  const { language } = runMiddleware({}, { 'accept-language': 'pt-br,pt;q=0.9' });
  expect(language).toBe('pt-BR');
});
