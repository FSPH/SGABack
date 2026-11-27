import type { Context } from "hono";
import { AnalyticsService } from "../../application/AnalyticsService.ts";
import { AnalyticsTimingsService } from "../../application/AnalyticsTimingsService.ts";
import { AnalyticsTargetsService, AnalyticsValidationError } from "../../application/AnalyticsTargetsService.ts";
import { getOperatorId } from "../../../../platform/auth/operatorId.ts";

const query = (c: Context) => c.req.query() as Record<string, string | undefined>;

/** Erros de validação => 400 `{error:"validation", issues:[{path,message}]}`; o resto sobe para o errorHandler global. */
async function guarded(c: Context, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof AnalyticsValidationError) return c.json({ error: "validation", issues: e.issues }, 400);
    throw e;
  }
}

export class AnalyticsController {
  static kpis(c: Context) {
    return guarded(c, async () => {
      const p = await AnalyticsService.prepare(query(c));
      const body = await AnalyticsService.kpis(p);
      c.header("Cache-Control", "no-store");
      return c.json(body);
    });
  }

  static timeseries(c: Context) {
    return guarded(c, async () => {
      const g = AnalyticsService.parseGranularity(query(c));
      const p = await AnalyticsService.prepare(query(c));
      return c.json(await AnalyticsService.timeseries(p, g));
    });
  }

  static demand(c: Context) {
    return guarded(c, async () => {
      const metric = AnalyticsService.parseMetric(query(c));
      const p = await AnalyticsService.prepare(query(c));
      return c.json(await AnalyticsService.demand(p, metric));
    });
  }

  static sla(c: Context) {
    return guarded(c, async () => {
      const { page, pageSize } = AnalyticsService.parseSlaQuery(query(c));
      const p = await AnalyticsService.prepare(query(c));
      const body = await AnalyticsService.sla(p, page, pageSize);
      c.header("Cache-Control", "no-store"); // carrega customerName (PII)
      return c.json(body);
    });
  }

  static slaSteps(c: Context) {
    return guarded(c, async () => {
      const p = await AnalyticsService.prepare(query(c));
      const body = await AnalyticsTimingsService.steps(p);
      c.header("Cache-Control", "no-store");
      return c.json(body);
    });
  }

  static slaOperators(c: Context) {
    return guarded(c, async () => {
      const p = await AnalyticsService.prepare(query(c));
      const body = await AnalyticsTimingsService.operators(p);
      c.header("Cache-Control", "no-store");
      return c.json(body);
    });
  }

  static export(c: Context) {
    return guarded(c, async () => {
      const q = AnalyticsService.parseExportQuery(query(c));
      const p = await AnalyticsService.prepare(query(c));
      const { filename, body } = await AnalyticsService.exportCsv(p, q);
      c.header("Content-Type", "text/csv; charset=utf-8");
      c.header("Content-Disposition", `attachment; filename="${filename}"`);
      c.header("Cache-Control", "no-store");
      return c.body(body);
    });
  }

  static getTargets(c: Context) {
    return guarded(c, async () => c.json(await AnalyticsTargetsService.get()));
  }

  static updateTargets(c: Context) {
    return guarded(c, async () => {
      const body = await c.req.json().catch(() => null);
      return c.json(await AnalyticsTargetsService.update(body, getOperatorId(c)));
    });
  }
}
