// Defined at build time for both the renderer and the embedded engine.
declare const __FRANKENSTEIN_BETA__: boolean;
export const isBeta = typeof __FRANKENSTEIN_BETA__ !== 'undefined' && __FRANKENSTEIN_BETA__;
