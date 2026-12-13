import {
  OAUTH_CALLBACK_CHANNEL,
  subscribeToOAuthCallbacks,
} from '../../frontend/src/utils/oauthCallbackChannel';

const post = (data: unknown) => {
  const sender = new BroadcastChannel(OAUTH_CALLBACK_CHANNEL);
  sender.postMessage(data);
  sender.close();
};

// BroadcastChannel delivery is asynchronous.
const flush = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('subscribeToOAuthCallbacks (#1754)', () => {
  it('notifies on a completed callback and stops after unsubscribe', async () => {
    const onComplete = jest.fn();
    const unsubscribe = subscribeToOAuthCallbacks(onComplete);

    post({ type: 'oauth-callback-complete' });
    await flush();
    expect(onComplete).toHaveBeenCalledTimes(1);

    unsubscribe();
    post({ type: 'oauth-callback-complete' });
    await flush();
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('ignores unrelated messages', async () => {
    const onComplete = jest.fn();
    const unsubscribe = subscribeToOAuthCallbacks(onComplete);

    post({ type: 'something-else' });
    post('oauth-callback-complete');
    await flush();
    unsubscribe();

    expect(onComplete).not.toHaveBeenCalled();
  });
});
