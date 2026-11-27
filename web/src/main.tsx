import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import { MapsPage } from './pages/MapsPage';
import { MapEditor } from './pages/MapEditor';
import { ArPage } from './pages/ArPage';
import { ReviewPage } from './pages/ReviewPage';
import { AppShell } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { loadConfig } from './api';
import './styles.css';

// Don't let a busy server block the first paint forever; the shell shows server health itself.
await Promise.race([loadConfig(), new Promise((r) => setTimeout(r, 4000))]);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <ErrorBoundary>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/" element={<MapsPage />} />
          <Route path="/maps/:id" element={<MapEditor />} />
          <Route path="/maps/:id/review" element={<ReviewPage />} />
        </Route>
        <Route path="/ar" element={<ArPage />} />
      </Routes>
      </ErrorBoundary>
    </BrowserRouter>
  </React.StrictMode>,
);
