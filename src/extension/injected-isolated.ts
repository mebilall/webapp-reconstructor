/**
 * ISOLATED-world message bridge injected ONLY after the user clicks
 * "I'm Logged In — Start Recording" in the Side Panel.
 * Zero scripts run prior to manual activation.
 */
(() => {
  const globalScope = window as unknown as {
    __webappReconstructorIsolatedActive?: boolean;
  };
  if (globalScope.__webappReconstructorIsolatedActive) {
    return;
  }
  globalScope.__webappReconstructorIsolatedActive = true;

  const MAIN_TO_EXT_EVENT = '__WEBAPP_RECONSTRUCTOR_MAIN_TO_EXT__';
  const EXT_TO_MAIN_EVENT = '__WEBAPP_RECONSTRUCTOR_EXT_TO_MAIN__';

  const onMainWorldEvent = (ev: Event) => {
    const custom = ev as CustomEvent<unknown>;
    if (!custom.detail) return;
    try {
      chrome.runtime.sendMessage({
        source: 'webapp-reconstructor-content',
        payload: custom.detail,
      }).catch(() => {
        // Service worker may be waking up
      });
    } catch {
      // Extension context invalidated
    }
  };

  window.addEventListener(MAIN_TO_EXT_EVENT, onMainWorldEvent);

  const onExtensionMessage = (
    message: { target?: string; command?: string; data?: unknown },
    _sender: chrome.runtime.MessageSender,
    sendResponse: (res?: unknown) => void
  ) => {
    if (!message || message.target !== 'webapp-reconstructor-page') {
      return false;
    }
    window.dispatchEvent(
      new CustomEvent(EXT_TO_MAIN_EVENT, {
        detail: {
          command: message.command,
          data: message.data,
        },
      })
    );
    if (message.command === 'STOP_CAPTURE') {
      window.removeEventListener(MAIN_TO_EXT_EVENT, onMainWorldEvent);
      chrome.runtime.onMessage.removeListener(onExtensionMessage);
      globalScope.__webappReconstructorIsolatedActive = false;
    }
    sendResponse({ ok: true });
    return false;
  };

  chrome.runtime.onMessage.addListener(onExtensionMessage);
})();
