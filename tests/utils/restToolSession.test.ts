import { restToolSession } from '../../src/utils/restToolSession.js';

test.each(['', 'shared'])('isolates REST session labels %s', (label) => {
  const headers = { 'x-session-id': label };
  const alice = { headers, user: { username: 'alice' } };
  const id = restToolSession(alice, 'api');
  if (label) expect(restToolSession(alice, 'api')).toBe(id);
  else expect(restToolSession(alice, 'api')).not.toBe(id);
  expect(restToolSession(alice, 'openapi')).not.toBe(id);
  expect(restToolSession({ headers, user: { username: 'bob' } }, 'api')).not.toBe(id);
  expect(restToolSession({ headers, bearerKey: { id: 'a' } }, 'api')).not.toBe(
    restToolSession({ headers, bearerKey: { id: 'b' } }, 'api'),
  );
  expect(restToolSession({ headers }, 'api')).not.toBe(restToolSession({ headers }, 'api'));
});
