import { Bot } from 'node-telegram-bot-api';
import { DatabaseService } from '../database/DatabaseService';
import { RateLimiter } from '../utils/rateLimiter';
import { ParserFactory } from '../parsers/ParserFactory';
import { YandexMapsService } from '../services/YandexMapsService';
// venue (нативная карточка) отключён. Для включения раскомментируйте и передайте в AdPresenter.
// import { LocationService } from '../services/LocationService';
import { AdPresenter } from '../services/AdPresenter';
import { TelegramSender } from '../services/TelegramSender';
import { NewAdSelector } from '../services/NewAdSelector';
import { Ad, Platform } from '../types';
import { logger } from '../utils/logger';
import { mapError } from '../utils/errorMapper';
import { LinkAcceptance } from '../utils/linkAcceptance';

export class BotHandler {
  private bot: Bot;
  private db: DatabaseService;
  private rateLimiter: RateLimiter;
  private userStates: Map<number, string> = new Map();
  private yandexMaps: YandexMapsService | null = null;
  private adPresenter: AdPresenter;
  private telegramSender: TelegramSender;
  private pendingLinks: Map<number, string> = new Map(); // userId -> URL для подтверждения

  constructor(token: string, db: DatabaseService) {
    this.bot = new Bot(token);
    this.db = db;
    this.rateLimiter = new RateLimiter(10, 60000);

    // Инициализируем Yandex Maps если есть API ключ
    const yandexApiKey = process.env.YANDEX_MAPS_API_KEY;
    const staticMapsApiKey = process.env.YANDEX_STATIC_MAPS_API_KEY;
    if (yandexApiKey) {
      this.yandexMaps = new YandexMapsService(yandexApiKey, staticMapsApiKey);
      logger.info('Yandex Maps service initialized');
    } else {
      logger.warn('YANDEX_MAPS_API_KEY not set, map features disabled');
    }

    // venue (нативная карточка) отключён — Yandex static maps работает.
    // Для включения: const locationService = new LocationService();
    // и передать locationService вторым аргументом в AdPresenter.
    this.adPresenter = new AdPresenter(this.yandexMaps);
    this.telegramSender = new TelegramSender(this.bot);

    this.setupHandlers();
  }

  private getMainKeyboard() {
    return {
      keyboard: [
        [{ text: '➕ Добавить ссылку' }],
        [{ text: '📋 Мои ссылки' }, { text: '🗑 Удалить все ссылки' }],
      ],
      resize_keyboard: true,
      persistent: true,
    };
  }

  private async sendMessage(
    chatId: number,
    text: string,
    options?: Record<string, unknown>
  ): Promise<void> {
    await this.bot.api.sendMessage({
      chat_id: chatId,
      text,
      ...(options ?? {}),
    } as any);
  }

  private setupHandlers(): void {
    this.bot.on('message', async (ctx) => {
      const msg = ctx.message;
      if (!msg || !msg.from || !msg.text) return;

      const chatId = msg.chat.id;
      const userId = msg.from.id;

      if (!this.rateLimiter.isAllowed(userId)) {
        await this.sendMessage(chatId, '⚠️ Слишком много запросов. Подождите минуту.');
        return;
      }

      if (msg.text === '/start') {
        await this.handleStart(chatId, userId, msg.from.username);
      } else if (msg.text === '➕ Добавить ссылку') {
        await this.handleAddLinkButton(chatId, userId);
      } else if (msg.text === '📋 Мои ссылки') {
        await this.handleMyLinks(chatId, userId);
      } else if (msg.text === '🗑 Удалить все ссылки') {
        await this.handleDeleteAllLinks(chatId, userId);
      } else if (this.userStates.get(userId) === 'awaiting_url') {
        await this.handleAddLink(chatId, userId, msg.text);
      } else if (msg.text && (msg.text.startsWith('http://') || msg.text.startsWith('https://'))) {
        // Пользователь отправил ссылку напрямую - показываем превью
        await this.handleDirectLink(chatId, userId, msg.text);
      }
    });

    this.bot.on('callback_query', async (ctx) => {
      const query = ctx.callbackQuery;
      if (!query || !query.message || !query.from) return;

      const chatId = query.message.chat.id;
      const userId = query.from.id;
      const data = query.data;

      if (!this.rateLimiter.isAllowed(userId)) {
        await this.bot.api.answerCallbackQuery({
          callback_query_id: query.id,
          text: 'Слишком много запросов',
        });
        return;
      }

      await this.bot.api.answerCallbackQuery({ callback_query_id: query.id });

      if (data === 'add_link') {
        await this.handleAddLinkButton(chatId, userId);
      } else if (data === 'my_links') {
        await this.handleMyLinks(chatId, userId);
      } else if (data?.startsWith('delete_')) {
        const linkId = parseInt(data.replace('delete_', ''), 10);
        await this.handleDeleteLink(chatId, linkId);
      } else if (data === 'delete_all') {
        await this.handleDeleteAllLinks(chatId, userId);
      } else if (data === 'confirm_delete_all') {
        await this.handleConfirmDeleteAll(chatId, userId);
      } else if (data === 'cancel_delete_all') {
        await this.handleCancelDeleteAll(chatId);
      } else if (data?.startsWith('check_')) {
        const linkId = parseInt(data.replace('check_', ''), 10);
        await this.handleCheckLink(chatId, linkId);
      } else if (data === 'confirm_add_link') {
        await this.handleConfirmAddLink(chatId, userId);
      } else if (data === 'cancel_add_link') {
        await this.handleCancelAddLink(chatId, userId);
      }
    });

    this.bot.catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Telegram bot error', { error: message });
    });

    logger.info('Bot handlers initialized');
  }

  async handleStart(chatId: number, userId: number, username?: string): Promise<void> {
    try {
      await this.db.createUser(userId, username || null);

      await this.sendMessage(
        chatId,
        '👋 Привет! Я помогу отслеживать новые объявления на Kufar, Onliner и av.by.\n\n' +
        'Используйте кнопки снизу для управления ссылками.',
        { reply_markup: this.getMainKeyboard() }
      );

      logger.info('User started bot', { userId, username });
    } catch (error: any) {
      logger.error('Failed to handle /start', { userId, error: error.message });
      await this.sendMessage(chatId, '❌ Произошла ошибка. Попробуйте позже.');
    }
  }

  async handleAddLinkButton(chatId: number, userId: number): Promise<void> {
    try {
      const user = await this.db.getUser(userId);
      if (!user) {
        await this.sendMessage(chatId, '❌ Пользователь не найден. Отправьте /start');
        return;
      }

      const linksCount = await this.db.getUserLinksCount(user.id);
      if (linksCount >= 10) {
        await this.sendMessage(chatId, '⚠️ Достигнут лимит в 10 ссылок. Удалите старые ссылки.');
        return;
      }

      this.userStates.set(userId, 'awaiting_url');

      await this.sendMessage(
        chatId,
        '📎 Отправьте ссылку на страницу поиска с фильтрами:\n\n' +
        '• Kufar.by - страница категории с фильтрами\n' +
        '• Onliner.by - Барахолка, Авто (страница поиска), Недвижимость (карта)\n' +
        '• av.by - страница поиска с фильтрами\n\n' +
        '⚠️ Не отправляйте ссылки на конкретные объявления!',
        { reply_markup: this.getMainKeyboard() }
      );
    } catch (error: any) {
      logger.error('Failed to handle add link button', { userId, error: error.message });
      await this.sendMessage(chatId, '❌ Произошла ошибка.');
    }
  }

  async handleAddLink(chatId: number, userId: number, url: string): Promise<void> {
    try {
      this.userStates.delete(userId);

      // Handle cancel
      if (url === '❌ Отмена') {
        const keyboard = {
          keyboard: [
            [{ text: '➕ Добавить ссылку' }, { text: '📋 Мои ссылки' }],
          ],
          resize_keyboard: true,
          persistent: true,
        };
        await this.sendMessage(chatId, '❌ Отменено.', { reply_markup: keyboard });
        return;
      }

      const assessment = LinkAcceptance.assess(url);
      if (!assessment.ok || !assessment.platform) {
        await this.sendMessage(
          chatId,
          `❌ ${assessment.reason || 'Некорректная ссылка'}\n\n` +
          'Поддерживаются страницы поиска:\n' +
          '• kufar.by/l/* (страница с фильтрами)\n' +
          '• ab.onliner.by/brand/model (без ID объявления)\n' +
          '• baraholka.onliner.by/* (страница категории)\n' +
          '• r.onliner.by/ak/ (карта с фильтрами)\n' +
          '• av.by/cars/* (страница поиска)'
        );
        return;
      }

      const user = await this.db.getUser(userId);
      if (!user) {
        await this.sendMessage(chatId, '❌ Пользователь не найден. Отправьте /start');
        return;
      }

      // Проверяем дубликаты
      const existingLinks = await this.db.getUserLinks(user.id);
      const isDuplicate = existingLinks.some(link => link.url === url);
      if (isDuplicate) {
        await this.sendMessage(chatId, '⚠️ Эта ссылка уже добавлена!');
        return;
      }

      // Test parsing before adding link
      await this.sendMessage(chatId, '⏳ Проверяю ссылку...');

      const parser = ParserFactory.getParser(assessment.platform);
      if (!parser) {
        await this.sendMessage(chatId, '❌ Парсер не найден.');
        return;
      }
      let testAds: Ad[] = [];
      try {
        testAds = await parser.parseUrl(url);

        if (testAds.length === 0) {
          await this.sendMessage(
            chatId,
            '❌ По этой ссылке не найдено объявлений.\n\n' +
            'Возможные причины:\n' +
            '• Неправильные фильтры\n' +
            '• Ссылка на конкретное объявление\n' +
            '• Временная проблема с сайтом\n\n' +
            'Попробуйте другую ссылку.'
          );
          return;
        }
      } catch (error: any) {
        logger.error('Failed to test parse link', { userId, url, error: error.message });
        await this.sendMessage(chatId, mapError(error));
        return;
      }

      // Link is valid, add it to database
      await this.db.createLink(user.id, url, assessment.platform);

      const platformEmoji: Record<Platform, string> = {
        kufar: '🟢',
        onliner: '🔵',
        av: '🚗',
      };

      const keyboard = {
        keyboard: [
          [{ text: '➕ Добавить ссылку' }, { text: '📋 Мои ссылки' }],
        ],
        resize_keyboard: true,
        persistent: true,
      };

      await this.sendMessage(
        chatId,
        `✅ Ссылка добавлена и работает!\n\n${platformEmoji[assessment.platform]} ${assessment.platform.toUpperCase()}\n${url}\n\n` +
        `Найдено объявлений: ${testAds.length}\n\n` +
        'Вы получите уведомление о новых объявлениях.',
        { reply_markup: keyboard }
      );

      // Show last 5 ads as preview (from oldest to newest)
      const previewAds = NewAdSelector.pick(testAds, 5).reverse();
      await this.sendMessage(chatId, `📋 Последние ${previewAds.length} объявлений:`);

      const formattedAds = await Promise.all(previewAds.map(ad => this.adPresenter.format(ad)));
      for (const formatted of formattedAds) {
        await this.telegramSender.send(chatId, formatted);
      }

      logger.info('Link added', { userId, platform: assessment.platform, url, adsFound: testAds.length });
    } catch (error: any) {
      logger.error('Failed to add link', { userId, url, error: error.message, stack: error.stack });
      await this.sendMessage(chatId, mapError(error));
    }
  }

  async handleDirectLink(chatId: number, userId: number, url: string): Promise<void> {
    try {
      // Проверяем валидность ссылки
      const assessment = LinkAcceptance.assess(url);
      if (!assessment.ok || !assessment.platform) {
        await this.sendMessage(chatId, `❌ ${assessment.reason || 'Эта ссылка не поддерживается. Используйте ссылки на Kufar, Onliner или av.by.'}`);
        return;
      }

      const parser = ParserFactory.getParser(assessment.platform);
      if (!parser) {
        await this.sendMessage(chatId, '❌ Парсер не найден.');
        return;
      }

      const user = await this.db.getUser(userId);
      if (!user) {
        await this.sendMessage(chatId, '❌ Пользователь не найден. Отправьте /start');
        return;
      }

      // Проверяем лимит
      const linksCount = await this.db.getUserLinksCount(user.id);
      if (linksCount >= 10) {
        await this.sendMessage(chatId, '⚠️ Достигнут лимит в 10 ссылок. Удалите старые ссылки.');
        return;
      }

      // Проверяем дубликаты
      const existingLinks = await this.db.getUserLinks(user.id);
      const isDuplicate = existingLinks.some(link => link.url === url);
      if (isDuplicate) {
        await this.sendMessage(chatId, '⚠️ Эта ссылка уже добавлена в ваш список!');
        return;
      }

      await this.sendMessage(chatId, '⏳ Проверяю ссылку...');

      // Парсим ссылку
      const testAds = await parser.parseUrl(url);

      if (testAds.length === 0) {
        await this.sendMessage(chatId, '❌ По этой ссылке не найдено объявлений.');
        return;
      }

      // Сохраняем ссылку для подтверждения
      this.pendingLinks.set(userId, url);

      const platformEmoji: Record<Platform, string> = {
        kufar: '🟢',
        onliner: '🔵',
        av: '🚗',
      };

      await this.sendMessage(
        chatId,
        `${platformEmoji[assessment.platform]} ${assessment.platform.toUpperCase()}\n${url}\n\n` +
        `Найдено объявлений: ${testAds.length}`
      );

      // Показываем превью - 5 самых свежих по дате (новые снизу)
      const previewAds = NewAdSelector.pick(testAds, 5).reverse();
      await this.sendMessage(chatId, `📋 5 самых свежих объявлений:`);

      const formattedAds = await Promise.all(previewAds.map(ad => this.adPresenter.format(ad)));
      for (const formatted of formattedAds) {
        await this.telegramSender.send(chatId, formatted);
      }

      // Кнопки подтверждения
      const confirmKeyboard = {
        inline_keyboard: [
          [
            { text: '✅ Добавить эту ссылку', callback_data: 'confirm_add_link' },
            { text: '❌ Отмена', callback_data: 'cancel_add_link' }
          ]
        ],
      };

      await this.sendMessage(
        chatId,
        '❓ Хотите добавить эту ссылку для отслеживания новых объявлений?',
        { reply_markup: confirmKeyboard }
      );

      logger.info('Direct link preview shown', { userId, platform: assessment.platform, url, adsFound: testAds.length });
    } catch (error: any) {
      logger.error('Failed to handle direct link', { userId, url, error: error.message, stack: error.stack });
      await this.sendMessage(chatId, mapError(error));
    }
  }

  async handleConfirmAddLink(chatId: number, userId: number): Promise<void> {
    try {
      const url = this.pendingLinks.get(userId);
      if (!url) {
        await this.sendMessage(chatId, '❌ Ссылка не найдена. Попробуйте отправить её снова.');
        return;
      }

      const assessment = LinkAcceptance.assess(url);
      if (!assessment.ok || !assessment.platform) {
        await this.sendMessage(chatId, '❌ Ошибка валидации ссылки.');
        this.pendingLinks.delete(userId);
        return;
      }

      const user = await this.db.getUser(userId);
      if (!user) {
        await this.sendMessage(chatId, '❌ Пользователь не найден.');
        this.pendingLinks.delete(userId);
        return;
      }

      // Добавляем ссылку
      await this.db.createLink(user.id, url, assessment.platform);
      this.pendingLinks.delete(userId);

      await this.sendMessage(
        chatId,
        '✅ Ссылка добавлена! Вы будете получать уведомления о новых объявлениях.',
        { reply_markup: this.getMainKeyboard() }
      );

      logger.info('Link confirmed and added', { userId, platform: assessment.platform, url });
    } catch (error: any) {
      logger.error('Failed to confirm add link', { userId, error: error.message });
      await this.sendMessage(chatId, '❌ Не удалось добавить ссылку.');
      this.pendingLinks.delete(userId);
    }
  }

  async handleCancelAddLink(chatId: number, userId: number): Promise<void> {
    try {
      this.pendingLinks.delete(userId);
      await this.sendMessage(
        chatId,
        '❌ Добавление ссылки отменено.',
        { reply_markup: this.getMainKeyboard() }
      );
    } catch (error: any) {
      logger.error('Failed to cancel add link', { userId, error: error.message });
    }
  }

  async handleMyLinks(chatId: number, userId: number): Promise<void> {
    try {
      const user = await this.db.getUser(userId);
      if (!user) {
        await this.sendMessage(chatId, '❌ Пользователь не найден. Отправьте /start');
        return;
      }

      const links = await this.db.getUserLinks(user.id);

      if (links.length === 0) {
        const keyboard = {
          inline_keyboard: [[{ text: '➕ Добавить ссылку', callback_data: 'add_link' }]],
        };
        await this.sendMessage(chatId, '📋 У вас пока нет ссылок.', { reply_markup: keyboard });
        return;
      }

      const platformEmoji: Record<Platform, string> = {
        kufar: '🟢',
        onliner: '🔵',
        av: '🚗',
      };

      for (const link of links) {
        // Skip unsupported platforms (like old 'realt' links)
        if (!platformEmoji[link.platform as Platform]) {
          continue;
        }

        const status = link.is_active ? '✅ Активна' : '❌ Неактивна';
        const keyboard = {
          inline_keyboard: [
            [
              { text: '🔍 Проверить', callback_data: `check_${link.id}` },
              { text: '🗑 Удалить', callback_data: `delete_${link.id}` }
            ]
          ],
        };

        await this.sendMessage(
          chatId,
          `${platformEmoji[link.platform as Platform]} ${link.platform.toUpperCase()}\n\n` +
          `${link.url}\n\n` +
          `Статус: ${status}`,
          { reply_markup: keyboard }
        );
      }
    } catch (error: any) {
      logger.error('Failed to show links', { userId, error: error.message });
      await this.sendMessage(chatId, '❌ Не удалось загрузить ссылки.');
    }
  }

  async handleDeleteLink(chatId: number, linkId: number): Promise<void> {
    try {
      await this.db.deleteLink(linkId);
      await this.sendMessage(chatId, '✅ Ссылка удалена.');
      logger.info('Link deleted', { linkId });
    } catch (error: any) {
      logger.error('Failed to delete link', { linkId, error: error.message });
      await this.sendMessage(chatId, '❌ Не удалось удалить ссылку.');
    }
  }

  async handleDeleteAllLinks(chatId: number, userId: number): Promise<void> {
    try {
      const user = await this.db.getUser(userId);
      if (!user) {
        await this.sendMessage(chatId, '❌ Пользователь не найден.');
        return;
      }

      const links = await this.db.getUserLinks(user.id);

      if (links.length === 0) {
        await this.sendMessage(chatId, '📋 У вас нет ссылок для удаления.');
        return;
      }

      // Запрашиваем подтверждение
      const confirmKeyboard = {
        inline_keyboard: [
          [
            { text: '✅ Да, удалить все', callback_data: 'confirm_delete_all' },
            { text: '❌ Отмена', callback_data: 'cancel_delete_all' }
          ]
        ],
      };

      await this.sendMessage(
        chatId,
        `⚠️ Вы уверены, что хотите удалить все ${links.length} ссылок?\n\nЭто действие нельзя отменить!`,
        { reply_markup: confirmKeyboard }
      );
    } catch (error: any) {
      logger.error('Failed to handle delete all links', { userId, error: error.message });
      await this.sendMessage(chatId, '❌ Произошла ошибка.');
    }
  }

  async handleConfirmDeleteAll(chatId: number, userId: number): Promise<void> {
    try {
      const user = await this.db.getUser(userId);
      if (!user) {
        await this.sendMessage(chatId, '❌ Пользователь не найден.');
        return;
      }

      const links = await this.db.getUserLinks(user.id);

      for (const link of links) {
        await this.db.deleteLink(link.id);
      }

      await this.sendMessage(
        chatId,
        `✅ Удалено ${links.length} ссылок.`,
        { reply_markup: this.getMainKeyboard() }
      );

      logger.info('All links deleted', { userId, count: links.length });
    } catch (error: any) {
      logger.error('Failed to delete all links', { userId, error: error.message });
      await this.sendMessage(chatId, '❌ Не удалось удалить ссылки.');
    }
  }

  async handleCancelDeleteAll(chatId: number): Promise<void> {
    try {
      await this.sendMessage(
        chatId,
        '❌ Удаление отменено.',
        { reply_markup: this.getMainKeyboard() }
      );
    } catch (error: any) {
      logger.error('Failed to cancel delete all', { error: error.message });
    }
  }

  async handleCheckLink(chatId: number, linkId: number): Promise<void> {
    try {
      const link = await this.db.getLink(linkId);
      if (!link) {
        await this.sendMessage(chatId, '❌ Ссылка не найдена.');
        return;
      }

      await this.sendMessage(chatId, '⏳ Проверяю ссылку...');

      const parser = ParserFactory.getParser(link.platform as Platform);
      if (!parser) {
        await this.sendMessage(chatId, '❌ Парсер не найден.');
        return;
      }

      const ads = await parser.parseUrl(link.url);
      
      // Превью - 5 самых свежих (новые снизу)
      const previewAds = NewAdSelector.pick(ads, 5).reverse();

      await this.sendMessage(chatId, `📋 Найдено ${ads.length} объявлений. Показываю 5 самых свежих:`);

      const formattedAds = await Promise.all(previewAds.map(ad => this.adPresenter.format(ad)));
      for (const formatted of formattedAds) {
        await this.telegramSender.send(chatId, formatted);
      }

      logger.info('Link checked', { linkId, adsFound: ads.length });
    } catch (error: any) {
      logger.error('Failed to check link', { linkId, error: error.message, stack: error.stack });
      await this.sendMessage(chatId, mapError(error));
    }
  }

  async sendNotification(telegramId: number, ad: Ad): Promise<boolean> {
    try {
      const formatted = await this.adPresenter.format(ad);
      const withHeader = { ...formatted, text: `📢 Новое объявление!\n\n${formatted.text}` };
      await this.telegramSender.send(telegramId, withHeader);
      return true;
    } catch (error: any) {
      if (error?.errorCode === 403 || error?.response?.statusCode === 403) {
        logger.warn('User blocked bot', { telegramId });
      } else {
        logger.error('Failed to send notification', {
          telegramId,
          adId: ad.id,
          error: error.message
        });
      }
      return false;
    }
  }

  async start(): Promise<void> {
    await this.bot.startPolling();
  }

  stop(): void {
    this.bot.stop();
    logger.info('Bot stopped');
  }
}
