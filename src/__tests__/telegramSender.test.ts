import { TelegramSender } from '../services/TelegramSender';
import { FormattedAd } from '../services/AdPresenter';

class FakeApi {
  sendMessage = jest.fn(async () => ({}));
  sendPhoto = jest.fn(async () => ({}));
  sendMediaGroup = jest.fn(async () => []);
  sendVenue = jest.fn(async () => ({}));
}

function makeApi() {
  const api = new FakeApi();
  return { api, bot: { api } as any };
}

function makeAd(media: string[] = []): FormattedAd {
  return { text: 'test ad', media };
}

describe('TelegramSender', () => {
  test('sends text and photos for an ad', async () => {
    const { api, bot } = makeApi();
    const sender = new TelegramSender(bot);

    await sender.send(123, makeAd(['http://img/1']));

    expect(api.sendMessage).toHaveBeenCalledWith({ chat_id: 123, text: 'test ad' });
    expect(api.sendPhoto).toHaveBeenCalledWith({ chat_id: 123, photo: 'http://img/1' });
    expect(api.sendMediaGroup).not.toHaveBeenCalled();
  });

  test('sends media group when there are several photos', async () => {
    const { api, bot } = makeApi();
    const sender = new TelegramSender(bot);

    await sender.send(123, makeAd(['http://img/1', 'http://img/2']));

    expect(api.sendMediaGroup).toHaveBeenCalledWith({
      chat_id: 123,
      media: [
        { type: 'photo', media: 'http://img/1' },
        { type: 'photo', media: 'http://img/2' },
      ],
    });
    expect(api.sendPhoto).not.toHaveBeenCalled();
  });

  test('falls back to a single photo when sendMediaGroup fails', async () => {
    const { api, bot } = makeApi();
    api.sendMediaGroup.mockRejectedValueOnce(new Error('bad request'));
    const sender = new TelegramSender(bot);

    await sender.send(123, makeAd(['http://img/1', 'http://img/2']));

    expect(api.sendMediaGroup).toHaveBeenCalledTimes(1);
    expect(api.sendPhoto).toHaveBeenCalledWith({ chat_id: 123, photo: 'http://img/1' });
  });

  test('paces sendBatch with a 3s delay between messages', async () => {
    jest.useFakeTimers();
    try {
      const { api, bot } = makeApi();
      const sender = new TelegramSender(bot);

      const promise = sender.sendBatch(123, [makeAd(['http://img/1']), makeAd(['http://img/2'])]);

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(api.sendMessage).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(2000);
      expect(api.sendMessage).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
      expect(api.sendMessage).toHaveBeenCalledTimes(2);

      await promise;
    } finally {
      jest.useRealTimers();
    }
  });
});
