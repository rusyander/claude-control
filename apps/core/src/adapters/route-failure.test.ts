import { describe, expect, it } from 'vitest';
import { isRouteFailure } from './route-failure.ts';

/** Класс ошибки API: сбой маршрута (спрос и повтор той же сессии) или ошибка самого хода. */
describe('isRouteFailure', () => {
  it.each([
    [null, 'API Error: Connection error.'],
    [null, 'API Error: Request timed out.'],
    [500, 'API Error: 500 Internal Server Error'],
    [502, 'API Error: 502 Bad Gateway'],
    [503, 'API Error: 503 Service Unavailable'],
    [599, 'API Error: 599'],
    [400, 'API Error: 400 model is not loaded'],
    [400, 'API Error: 400 {"error":{"message":"model is not running"}}'],
    [400, 'API Error: 400 Model unavailable'],
    [400, 'API Error: 400 Loading model'],
  ])('route class: %s «%s»', (status, text) => {
    expect(isRouteFailure({ status }, text)).toBe(true);
  });

  it.each([
    [400, 'API Error: 400 prompt is too long: 210000 tokens > 200000 maximum'],
    [400, 'API Error: 400 invalid_request_error: messages.0.content is empty'],
    [401, 'API Error: 401 invalid x-api-key'],
    [403, 'API Error: 403 forbidden'],
    [404, 'API Error: 404 model not loaded'],
    [413, 'API Error: 413 request too large'],
    [429, 'API Error: 429 rate limit, model unavailable for you'],
    [499, 'API Error: 499 client closed'],
    [600, 'API Error: 600'],
  ])('the turn own error, plain path: %s «%s»', (status, text) => {
    expect(isRouteFailure({ status }, text)).toBe(false);
  });
});
