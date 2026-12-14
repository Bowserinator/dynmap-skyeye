import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'leaflet/dist/leaflet.css';
import 'vis-timeline/styles/vis-timeline-graph2d.css';
import './index.css';
import { QueuePage } from './frontend/QueuePage';
import { SkyeyeViewer } from './frontend/SkyeyeViewer';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root container #root not found');
}

const isQueuePage = window.location.pathname.replace(/\/+$/, '') === '/queue';

createRoot(container).render(
  <StrictMode>{isQueuePage ? <QueuePage /> : <SkyeyeViewer />}</StrictMode>
);
