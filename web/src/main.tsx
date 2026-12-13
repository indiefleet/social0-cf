import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import "./index.css";
import { AuthGate, useApp } from "./lib/app";
import { ToastProvider } from "./components/ui";
import { Shell } from "./components/Shell";
import Login from "./pages/Login";
import Setup from "./pages/Setup";
import Connections from "./pages/Connections";
import Composer from "./pages/Composer";
import Posts from "./pages/Posts";
import PostDetail from "./pages/PostDetail";
import Settings from "./pages/Settings";

function Home() {
  const { setupDone } = useApp();
  return <Navigate to={setupDone ? "/posts" : "/setup"} replace />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <ToastProvider>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route element={<AuthGate />}>
            <Route element={<Shell />}>
              <Route index element={<Home />} />
              <Route path="setup" element={<Setup />} />
              <Route path="connections" element={<Connections />} />
              <Route path="new" element={<Composer />} />
              <Route path="posts" element={<Posts />} />
              <Route path="posts/:id" element={<PostDetail />} />
              <Route path="settings" element={<Settings />} />
              <Route path="*" element={<Home />} />
            </Route>
          </Route>
        </Routes>
      </ToastProvider>
    </BrowserRouter>
  </StrictMode>,
);
