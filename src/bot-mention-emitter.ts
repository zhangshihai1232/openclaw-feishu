type MessageSentWithIdHandler = (event: {
  to: string;
  content: string;
  messageId: string;
  chatId: string;
  accountId?: string;
}) => void | Promise<void>;

class BotMentionEmitter {
  private handlers: MessageSentWithIdHandler[] = [];

  on(handler: MessageSentWithIdHandler): void {
    this.handlers.push(handler);
  }

  clear(): void {
    this.handlers = [];
  }

  async emit(event: {
    to: string;
    content: string;
    messageId: string;
    chatId: string;
    accountId?: string;
  }): Promise<void> {
    for (const handler of this.handlers) {
      try {
        await handler(event);
      } catch (error) {
        console.error("[feishu-bot-mention-emitter] Handler error:", error);
      }
    }
  }
}

const emitter = new BotMentionEmitter();

export function getBotMentionEmitter(): BotMentionEmitter {
  return emitter;
}
