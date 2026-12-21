import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import '@blocknote/mantine/style.css';
import './notion.css';
import App from './App.tsx';

async function boot() {
  // The in-memory mock exists only in dev builds (`?mock=1`); the production bundle drops this branch.
  if (import.meta.env.DEV && location.search.includes('mock=1')) await import('./dev-mock');
  createRoot(document.getElementById('root')!).render(<StrictMode><BrowserRouter><App /></BrowserRouter></StrictMode>);
}
void boot();
