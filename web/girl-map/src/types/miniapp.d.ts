export {};

declare global {
  interface Window {
    miniapp?: {
      track?: (name: string, params?: Record<string, string | number | boolean>) => void;
    };
  }
}
