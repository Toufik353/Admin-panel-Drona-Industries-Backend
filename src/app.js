import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { config } from './config.js';
import { pool } from './db.js';
import { errorHandler, notFoundHandler } from './lib/errors.js';
import { requireAdmin, requireRole } from './middleware/auth.js';
import accountRoutes from './routes/account.js';
import adminAuthRoutes, { makeAuthLimiter } from './routes/adminAuth.js';
import adminDealerRoutes from './routes/adminDealers.js';
import adminInsightRoutes from './routes/adminInsights.js';
import adminPriceListRoutes from './routes/adminPriceLists.js';
import adminUserRoutes from './routes/adminUsers.js';
import dealerAppRoutes from './routes/dealerApp.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (config.isProd) app.set('trust proxy', 1);

  app.use(helmet());
  app.use(cors({ origin: config.webAppUrl, credentials: true }));
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.get('/api/health', async (req, res) => {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  });

  // Owner admin portal
  app.use('/api/admin/auth', adminAuthRoutes);
  app.use('/api/admin/dealers', requireAdmin, adminDealerRoutes);
  app.use('/api/admin/price-lists', requireAdmin, adminPriceListRoutes);
  app.use('/api/admin/users', requireAdmin, requireRole('owner'), adminUserRoutes);
  app.use('/api/admin', requireAdmin, adminInsightRoutes);

  // Invitation / password-reset links (admins and dealers)
  app.use('/api/account', makeAuthLimiter(60), accountRoutes);

  // Dealer mobile application
  app.use('/api/dealer', dealerAppRoutes);

  app.use('/api', notFoundHandler);

  // In production the built portal is served by this same process.
  const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
  if (config.isProd && fs.existsSync(webDist)) {
    app.use(express.static(webDist, { index: false, maxAge: '1h' }));
    app.get('/{*path}', (req, res) => res.sendFile(path.join(webDist, 'index.html')));
  }

  app.use(errorHandler);
  return app;
}
