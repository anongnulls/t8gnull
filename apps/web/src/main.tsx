import React from "react";
import ReactDOM from "react-dom/client";

import "./index.css";
import "./t8gnull-theme.css";

import { trackKeyboardLayout } from "./keyboardLayout";
import { trackScrollActivity } from "./lib/scrollActivity";
import { isElectron } from "./env";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { preloadThreadRouteView } from "./components/LazyThreadRouteView";
import { whenLocaleReady } from "./i18n/runtime";
import { chunkLoadState } from "./lib/chunkReloadGuard";

const stopTrackingKeyboardLayout = trackKeyboardLayout();
const stopTrackingScrollActivity = trackScrollActivity();
import.meta.hot?.dispose(() => {
  stopTrackingKeyboardLayout();
  stopTrackingScrollActivity();
});

async function start() {
  // Load and evaluate bundled modules while the desktop backend binds. App services
  // synchronously read the endpoint and bootstrap credential, so wait before starting them.
  if (isElectron) await window.desktopBridge?.waitForLocalEnvironment?.();
  const router = startAppServices();
  const app = <AppRoot router={router} />;

  const initialRouteLoad = router.load();
  if (isElectron) {
    // Preload the /_chat route chunk while Electron's root auth check waits on the local server.
    const chatRoute = router.routesById["/_chat"];
    const { matchedRoutes, routeParams } = router.getMatchedRoutes(router.state.location.pathname);
    if (routeParams?.draftId || (routeParams?.environmentId && routeParams.threadId)) {
      preloadThreadRouteView();
    }
    if (matchedRoutes.includes(chatRoute)) {
      void router.loadRouteChunk(chatRoute)?.catch(() => undefined);
    }
  }

  return initialRouteLoad
    .then(whenLocaleReady)
    .then(() => {
      if (chunkLoadState.reloadScheduled) return;
      ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
        <React.StrictMode>{app}</React.StrictMode>,
      );
    })
    .catch((error: unknown) => {
      if (chunkLoadState.reloadScheduled) return;
      throw error;
    });
}

export const startup = start();
