import React from 'react';
import ReactDOM from 'react-dom/client';
import '@/shared/i18n';
import '@proctoring/ui/tokens.css';
import '@proctoring/ui/ornaments.css';
import './styles.css';
import App from './App';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
