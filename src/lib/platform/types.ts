export interface ShareInput {
  canvas: HTMLCanvasElement;
  text: string;
}

export interface HistoryStorage {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
}

export interface PlatformAdapter {
  name: "telegram" | "web";
  userId?: number;
  historyStorage?: HistoryStorage;
  share(input: ShareInput): Promise<void>;
  // есть только там, где платформа даёт нативный сканер (телега);
  // null — пользователь закрыл сканер, не отсканировав
  scanQr?(): Promise<string | null>;
}
