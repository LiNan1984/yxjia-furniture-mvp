/**
 * 多租户家具 AI 平台总装配入口
 *
 * 职责：
 * 1. 初始化多租户 SQLite 数据层及 3 家示范种子租户（yinxing / longjiang-muye / nankang-songhe）
 * 2. 自动创建租户隔离上传目录（uploads/tenants）
 * 3. 挂载四大业务 API 路由：/api/t、/api/studio、/api/ops、/api/mall
 * 4. 挂载静态与 SPA 入口：/uploads/tenants、/studio、/ops、/mall、/s/:slug（白标独立展厅）
 */

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { initPlatformDb, ROOT_DIR } from './db/sqlite.js';
import { createTenantPublicRouter } from './routes/tenant-public.js';
import { createStudioRouter } from './routes/studio.js';
import { createOpsRouter } from './routes/ops.js';
import { createMallRouter } from './routes/mall.js';
import { startRetentionScheduler } from './services/retention-cleanup.js';
import { startDailyBriefingScheduler } from './services/daily-briefing.js';
import { startLeadPoolScheduler } from './services/lead-pool.js';

const STATIC_EXT_RE = /\.(js|mjs|cjs|css|map|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|otf|json|txt|xml|mp3|wav|ogg|mp4|webm|pdf)$/i;

function isStaticAssetPath(urlPath) {
  return STATIC_EXT_RE.test(String(urlPath || ''));
}

function sendSpaEntry(res, filePath, fallbackName = '页面') {
  if (!fs.existsSync(filePath)) {
    return res.status(404).type('text/plain; charset=utf-8').send(`${fallbackName}入口尚未就绪`);
  }
  return res.sendFile(filePath);
}

/**
 * 将多租户平台 API 与页面路由挂载到 Express 应用实例
 *
 * @param {import('express').Express} app
 * @param {{ ROOT?: string, DATA_DIR?: string, UPLOADS_DIR?: string, PUBLIC_DIR?: string, IMAGES_DIR?: string }} [paths]
 */
export async function mountPlatform(app, paths = {}) {
  const ROOT = paths.ROOT || ROOT_DIR;
  const DATA_DIR = paths.DATA_DIR || path.join(ROOT, 'data');
  const UPLOADS_DIR = paths.UPLOADS_DIR || path.join(ROOT, 'uploads');
  const PUBLIC_DIR = paths.PUBLIC_DIR || path.join(ROOT, 'src');
  const IMAGES_DIR = paths.IMAGES_DIR || path.join(ROOT, 'public', 'images');

  const TENANTS_UPLOADS_DIR = path.join(UPLOADS_DIR, 'tenants');
  for (const dir of [DATA_DIR, UPLOADS_DIR, TENANTS_UPLOADS_DIR]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  // 1. 初始化多租户 SQLite 与 3 家示范租户（幂等）
  const initInfo = initPlatformDb();
  app.locals.platformUploadsDir = UPLOADS_DIR;
  startRetentionScheduler({ uploadsDir: UPLOADS_DIR });
  startDailyBriefingScheduler();
  startLeadPoolScheduler();

  // 2. 实例化并挂载四大 API 路由
  const tenantPublicRouter = createTenantPublicRouter({ ROOT, UPLOADS_DIR, PUBLIC_DIR, IMAGES_DIR });
  const studioRouter = createStudioRouter({ ROOT, UPLOADS_DIR, PUBLIC_DIR, IMAGES_DIR });
  const opsRouter = createOpsRouter();
  const mallRouter = createMallRouter();

  app.use('/api/t', tenantPublicRouter);
  app.use('/api/studio', studioRouter);
  app.use('/api/ops', opsRouter);
  app.use('/api/mall', mallRouter);

  // 3. 租户隔离上传文件静态服务（在独立挂载或单测场景下同样生效）
  app.use('/uploads/tenants', express.static(TENANTS_UPLOADS_DIR, {
    fallthrough: true,
    maxAge: '1d',
  }));

  // 4. 三大平台独立前端 SPA：/studio、/ops、/mall
  const spaMounts = [
    { prefix: '/studio', dir: path.join(PUBLIC_DIR, 'studio'), label: '商家工作台' },
    { prefix: '/ops', dir: path.join(PUBLIC_DIR, 'ops'), label: '平台运维大盘' },
    { prefix: '/mall', dir: path.join(PUBLIC_DIR, 'mall'), label: '产业带发现广场' },
  ];

  for (const spa of spaMounts) {
    app.use(spa.prefix, express.static(spa.dir, {
      index: 'index.html',
      fallthrough: true,
    }));
    app.get([spa.prefix, `${spa.prefix}/*`], (req, res, next) => {
      if (isStaticAssetPath(req.path)) return next();
      return sendSpaEntry(res, path.join(spa.dir, 'index.html'), spa.label);
    });
  }

  // 5. 多租户白标独立展厅入口：/s/:slug 及子路径 → 复用 src/axing/index.html
  const axingIndexHtml = path.join(PUBLIC_DIR, 'axing', 'index.html');
  app.get(['/s/:slug', '/s/:slug/*'], (req, res, next) => {
    if (isStaticAssetPath(req.path)) return next();
    return sendSpaEntry(res, axingIndexHtml, '品牌独立展厅');
  });

  if (process.env.NODE_ENV !== 'test') {
    console.info(
      `[platform] 多租户平台已挂载 (租户数=${initInfo.tenantCount}) · API: /api/t, /api/studio, /api/ops, /api/mall · 入口: /s/:slug, /studio, /ops, /mall`
    );
  }

  return {
    initInfo,
    routers: {
      tenantPublicRouter,
      studioRouter,
      opsRouter,
      mallRouter,
    },
  };
}

export default mountPlatform;
