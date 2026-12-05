// SPDX-License-Identifier: AGPL-3.0-or-later
import { render } from "preact";
import { App } from "./app";
import { ErrorBoundary, FatalScreen } from "./components";
import "./styles.css";

const root = document.getElementById("app")!;
render(
  <ErrorBoundary fallback={(error, reset) => <FatalScreen error={error} onRetry={() => { reset(); location.reload(); }} />}>
    <App />
  </ErrorBoundary>,
  root,
);
