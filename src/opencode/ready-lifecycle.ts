import { logger } from "../utils/logger.js";

export type OpencodeReadyHandler = (reason: string) => Promise<void> | void;

export class OpencodeReadyLifecycle {
  private ready = false;
  private outageCount = 0;
  private handlers = new Set<OpencodeReadyHandler>();
  startingManually = false;

  get connectionRevision(): number {
    return this.outageCount;
  }

  onReady(handler: OpencodeReadyHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  isReady(): boolean {
    return this.ready;
  }

  async notifyReady(reason: string): Promise<boolean> {
    if (this.ready) {
      logger.debug(`[OpenCodeReady] Ready notification ignored: reason=${reason}`);
      return false;
    }

    this.ready = true;
    logger.info(`[OpenCodeReady] OpenCode server is ready: reason=${reason}`);

    for (const handler of this.handlers) {
      try {
        await handler(reason);
      } catch (error) {
        logger.warn(`[OpenCodeReady] Ready handler failed: reason=${reason}`, error);
      }
    }

    return true;
  }

  notifyUnavailable(reason: string): boolean {
    if (!this.ready) {
      logger.debug(`[OpenCodeReady] Unavailable notification ignored: reason=${reason}`);
      return false;
    }

    this.ready = false;
    this.outageCount += 1;
    logger.warn(`[OpenCodeReady] OpenCode server became unavailable: reason=${reason}`);
    return true;
  }
}
