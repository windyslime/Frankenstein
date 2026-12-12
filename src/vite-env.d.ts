/// <reference types="vite/client" />

declare module '*.svg?raw' {
  const content: string;
  export default content;
}

interface FrankensteinDesktopBridge {
  isElectron: boolean;
  pickDirectory: () => Promise<string | null>;
}

declare global {
  interface Window {
    frankensteinDesktop?: FrankensteinDesktopBridge;
  }
}

export {};
