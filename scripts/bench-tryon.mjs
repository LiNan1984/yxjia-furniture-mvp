#!/usr/bin/env node
/**
 * P0 境内合规模型与试摆/棚拍全链路一键实测脚本
 *
 * 用法：
 *   node scripts/bench-tryon.mjs               # 完整跑 LLM(step-5 双协议) + ASR + 试摆/棚拍样本 + GB 45438 校验
 *   node scripts/bench-tryon.mjs --limit=10    # 指定试摆样本组数（默认 3，可配 10 组真图实测）
 */

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatComplete, transcribeAudioBuffer, getLlmStatus } from '../src/platform/services/llm-client.js';
import { applyGb45438Compliance } from '../src/platform/services/watermark.js';
import { generateStudioReshootImage } from '../src/platform/services/tryon-router.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'tmp', 'tryon-bench');

function parseArgs() {
  const args = process.argv.slice(2);
  let limit = 3;
  for (const a of args) {
    const m = a.match(/^--limit=(\d+)$/);
    if (m) limit = Math.max(1, Math.min(20, parseInt(m[1], 10)));
  }
  return { limit };
}

function makeSilentWav(durationSec = 1) {
  const sampleRate = 8000;
  const dataLen = sampleRate * 2 * durationSec;
  const wav = Buffer.alloc(44 + dataLen);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataLen, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataLen, 40);
  return wav;
}

async function run() {
  const { limit } = parseArgs();
  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('=== [1/4] LLM & ASR 配置快照（已脱敏） ===');
  const status = getLlmStatus();
  console.log(JSON.stringify({
    ...status,
    arkKeyConfigured: Boolean(process.env.ARK_API_KEY),
    arkImageModel: process.env.ARK_IMAGE_MODEL || '(未显式设置，推荐开通后设为 doubao-seedream-5-0-flash-260915)',
    dashScopeConfigured: Boolean(process.env.DASHSCOPE_API_KEY),
    receiptSecretConfigured: Boolean(process.env.PLATFORM_RECEIPT_SECRET),
  }, null, 2));

  console.log('\n=== [2/4] Step Plan step-5 双协议实测 ===');
  const tOpenAI = Date.now();
  const rOpenAI = await chatComplete({
    protocol: 'openai',
    system: '你是专业家居导购顾问，语气克制专业，不用表情符号。',
    messages: [{ role: 'user', content: '家里客厅宽3.6米，养了两只猫，推荐什么材质和长度的沙发？控制在60字内。' }],
    maxTokens: 1024,
  });
  console.log('[OpenAI /chat/completions]', {
    ok: rOpenAI.ok,
    model: rOpenAI.model,
    latencyMs: Date.now() - tOpenAI,
    text: rOpenAI.text,
    error: rOpenAI.error || undefined,
  });

  const tAnthropic = Date.now();
  const rAnthropic = await chatComplete({
    protocol: 'anthropic',
    system: '你是工厂招商经理，回答简洁务实。',
    messages: [{ role: 'user', content: '终端门店如何一键认领工厂爆款并按1.8倍加价？40字内回答。' }],
    maxTokens: 1024,
  });
  console.log('[Anthropic /messages]', {
    ok: rAnthropic.ok,
    model: rAnthropic.model,
    latencyMs: Date.now() - tAnthropic,
    text: rAnthropic.text,
    error: rAnthropic.error || undefined,
  });

  console.log('\n=== [3/4] StepAudio 2.5 方言 ASR 实测 ===');
  const tAsr = Date.now();
  const rAsr = await transcribeAudioBuffer(makeSilentWav(1), { mimetype: 'audio/wav' });
  console.log('[StepAudio ASR]', {
    ok: rAsr.ok,
    provider: rAsr.provider,
    model: rAsr.model,
    latencyMs: Date.now() - tAsr,
    text: rAsr.text,
    error: rAsr.error || undefined,
  });

  console.log(`\n=== [4/4] 试摆合规水印 & AI 棚拍重生实测（样本数=${limit}） ===`);
  const pairs = [
    { name: '现代简约科技布三人沙发', room: 'src/images/default-room.jpg', product: 'src/images/sofa-1.jpg' },
    { name: '意式提花转角客厅沙发', room: 'src/images/default-room.jpg', product: 'src/images/sofa-tihua.jpg' },
    { name: '北欧实木双人软包床', room: 'src/images/default-room.jpg', product: 'src/images/bed-double.jpg' },
    { name: '岩板实木电视柜', room: 'src/images/default-room.jpg', product: 'src/images/cabinet-tv.jpg' },
    { name: '实木对开门大衣柜', room: 'src/images/default-room.jpg', product: 'src/images/cabinet-wardrobe.jpg' },
  ];

  const report = [];
  for (let i = 0; i < Math.min(limit, pairs.length); i++) {
    const sample = pairs[i];
    const prodPath = path.join(ROOT, sample.product);
    const prodBuf = fs.readFileSync(prodPath);

    // 1) AI 棚拍重生实测
    const reshoot = await generateStudioReshootImage({
      tenantId: 'bench_preview',
      productBuffer: prodBuf,
      productName: sample.name,
      sceneStyle: i % 2 === 0 ? 'warm_minimal' : 'pure_white',
      uploadsDir: path.join(OUT_DIR, 'uploads'),
    });

    // 2) GB 45438-2025 显/隐式标识烧录验证
    const roomBuf = fs.readFileSync(path.join(ROOT, sample.room));
    const compliant = await applyGb45438Compliance(roomBuf, {
      jobId: `bench_job_${i + 1}`,
      tenantId: 'bench_preview',
      provider: process.env.ARK_IMAGE_MODEL ? 'ark_seedream' : 'preview_fallback',
      modelId: process.env.ARK_IMAGE_MODEL || 'local_bench',
      visibleBadgeText: 'AI 生成试摆 · 仅供参考',
    });

    const outWatermarked = path.join(OUT_DIR, `gb45438-sample-${i + 1}.jpg`);
    fs.writeFileSync(outWatermarked, compliant.buffer);
    const rawStr = compliant.buffer.toString('latin1');
    const hasImplicitMeta = rawStr.includes('AIGC') || rawStr.includes('GB45438') || rawStr.includes('bench_job_');

    report.push({
      sample: sample.name,
      reshootGrade: reshoot.resultGrade,
      reshootProvider: reshoot.provider,
      reshootLatencyMs: reshoot.latencyMs,
      reshootBytes: reshoot.bytes,
      gb45438Bytes: compliant.buffer.length,
      gb45438ImplicitMetaVerified: hasImplicitMeta,
      watermarkedFile: path.relative(ROOT, outWatermarked),
    });
  }

  console.table(report);
  fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    llmOpenAI: { ok: rOpenAI.ok, model: rOpenAI.model },
    llmAnthropic: { ok: rAnthropic.ok, model: rAnthropic.model },
    asr: { ok: rAsr.ok, model: rAsr.model },
    samples: report,
  }, null, 2));
  console.log(`\n实测完成，详细报告与样图已写入: ${path.relative(ROOT, OUT_DIR)}`);
}

run().catch((err) => {
  console.error('[bench-tryon] failed:', err);
  process.exit(1);
});
