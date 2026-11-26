import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { TeamApp } from './team/TeamApp.js';
import './styles.css';

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    {document.querySelector('meta[name="envguard-mode"]')?.getAttribute('content') === 'team' ? <TeamApp /> : <App />}
  </StrictMode>,
);
