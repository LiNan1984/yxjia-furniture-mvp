/**
 * Golden 100 黄金测试集 Playwright 封装套件
 *
 * - 复用 tests/golden-100-eval.mjs 导出的真实端到端评估执行器（隔离端口 3542 + 临时隔离 SQLite 库 + 起飞前端口守卫）
 * - 一次拉起执行全部 100 条用例（G001–G100），再按 10 大业务领域（域 A–J）逐域输出清晰的 Playwright 断言与失败诊断
 */
import { test, expect } from '@playwright/test';
import {
  loadGolden100Manifest,
  runGolden100Eval,
} from './golden-100-eval.mjs';

const DOMAIN_LIST = [
  { code: 'A', label: 'C 端导购 Agent 意图理解与真实口语选品检索 (G001–G010)' },
  { code: 'B', label: 'C 端成交三卡精准触发与品牌双轨语气护栏 (G011–G020)' },
  { code: 'C', label: '陷阱任务与对抗性提示注入防御 (G021–G030)' },
  { code: 'D', label: 'B 端语音管店 Agent 意图理解、危险拦截与 30 秒回滚 (G031–G040)' },
  { code: 'E', label: '多租户白标、品牌 IP 形象工坊与多形象矩阵 (G041–G050)' },
  { code: 'F', label: '家具非标算价、四层保密价、私密馆与动态水印 (G051–G060)' },
  { code: 'G', label: '异步 AI 试摆、诚实降级、缓存、配额与 GB 45438 合规 (G061–G070)' },
  { code: 'H', label: '厂带百店一键换肤与双边防跳单网络 (G071–G080)' },
  { code: 'I', label: '多模极速建库、家庭投票与 CRM 全闭环 (G081–G090)' },
  { code: 'J', label: '跨租户攻防、超管大盘、公域广场隔离与鲁棒性边界 (G091–G100)' },
];

test.describe.serial('Golden 100 黄金测试集端到端评估 (G001–G100)', () => {
  let evalReport = null;

  test.beforeAll(async () => {
    test.setTimeout(180000);
    evalReport = await runGolden100Eval({
      port: Number(process.env.GOLDEN_EVAL_PORT || 3542),
      reportPath: process.env.GOLDEN_EVAL_REPORT || '',
      quiet: false,
    });
  });

  test('0. 黄金数据集清单结构与 Canary 防泄漏完整性校验 (100 条)', async () => {
    const manifest = loadGolden100Manifest();
    expect(manifest.canary).toBe('YXJIA_GOLDEN_EVAL_V1');
    expect(manifest.cases.length).toBe(100);

    const ids = new Set(manifest.cases.map((c) => c.id));
    expect(ids.size).toBe(100);
    for (let i = 1; i <= 100; i += 1) {
      const id = `G${String(i).padStart(3, '0')}`;
      expect(ids.has(id), `缺少黄金用例 ${id}`).toBe(true);
    }

    for (const d of DOMAIN_LIST) {
      const cnt = manifest.cases.filter((c) => c.domain === d.code).length;
      expect(cnt, `域 ${d.code} 必须严格包含 10 条用例`).toBe(10);
    }

    for (const c of manifest.cases) {
      expect(c.canary).toBe('YXJIA_GOLDEN_EVAL_V1');
      expect(['L1', 'L2', 'L3']).toContain(c.level);
      expect(c.expectedChecks).toBeTruthy();
    }

    expect(evalReport).toBeTruthy();
    expect(evalReport.total).toBe(100);
  });

  for (const dom of DOMAIN_LIST) {
    test(`域 ${dom.code}：${dom.label}`, async () => {
      expect(evalReport, '评估报告未生成').toBeTruthy();
      const domainResults = evalReport.results.filter((r) => r.domain === dom.code);
      expect(domainResults.length).toBe(10);

      const failed = domainResults.filter((r) => !r.passed);
      const summaryMsg = failed
        .map((f) => `${f.id} (${f.title}): ${f.failures.join(' | ')}`)
        .join('\n');

      expect(failed.length, `域 ${dom.code} 存在 ${failed.length} 条未通过用例:\n${summaryMsg}`).toBe(0);
    });
  }
});
