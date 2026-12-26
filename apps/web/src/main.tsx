import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { App } from "./App.js";
import { AppError, ErrorBoundary } from "./components/ErrorBoundary.js";
import { LeaveBlocker } from "./components/LeaveBlocker.js";
import { watchInstall } from "./lib/install.js";
import { createQueryClient } from "./lib/queryClient.js";
import { startUpdateWatch } from "./lib/swUpdate.js";
import "./styles.css";

const queryClient = createQueryClient();

// The service worker is built for production only (vite-plugin-pwa); the page registers it and
// offers new builds (lib/swUpdate.ts).
if (import.meta.env.PROD) startUpdateWatch();

// The browser offers the installation once, often before Settings is open.
watchInstall(window);

// One catch-all route: App holds the routes. A data router, because only that can hold the
// browser's Back button while a form has unsaved edits (LeaveBlocker). The boundary is
// inside the route: the router would show its own page for an error that reaches it.
const router = createBrowserRouter([
  {
    path: "*",
    element: (
      <>
        <LeaveBlocker />
        <ErrorBoundary fallback={(error) => <AppError error={error} />}>
          <App />
        </ErrorBoundary>
      </>
    ),
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary fallback={(error) => <AppError error={error} />}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
