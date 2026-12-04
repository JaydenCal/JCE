// The one shared gate for plan set exports (PDF and DXF). Every export path (desktop menu, phone Export sheet, __ps.premium.exportFree,
// Send to JCE) ends in runExport (src/premium/export-client.js), which calls exportGate. Pure except for confirmExportWarnings.
//   blocks    hard cases: no lot loaded, or the building physically over the lot boundary. The export does not run.
//   warnings  setbacks not met, and a unit or strata complex lot. The person is asked to confirm; the export may go ahead.
// A planning limit (floor area, setback) on a granny flat is not a block.

import { lotOf } from '../model/placement.js';
import { lotChecks } from '../site/lot-checks.js';
import { commonPropertyInfo, strataLotInfo } from '../site/common-property.js';

export const GATED_TYPES = ['pdf', 'dxf'];
export const NO_LOT_MESSAGE = 'No lot is loaded, so the plan set cannot be made yet. Find your address to load the lot, then export again.';
export const OVER_BOUNDARY_MESSAGE = 'The building is over the lot boundary, so the plan set cannot be made yet. Move it inside the boundary, then export again.';

export class ExportBlockedError extends Error {
  constructor(message, code = 'EXPORT_BLOCKED') { super(message); this.name = 'ExportBlockedError'; this.code = code; }
}

/** exportGate(project, type) -> { blocks: [string], warnings: [string], setbackLines: [string], notes: [string] }
 *  notes: plan set notes that do not ask anything (a numbered NSW strata lot: setbacks may not apply). */
export function exportGate(project, type = 'pdf') {
  const out = { blocks: [], warnings: [], setbackLines: [], notes: [] };
  if (!GATED_TYPES.includes(type)) return out;
  const lot = lotOf(project);
  if (!lot) { out.blocks.push(NO_LOT_MESSAGE); return out; }
  const strata = strataLotInfo(lot);
  if (strata) out.notes.push(strata.message);
  const checks = lotChecks(project);
  if (checks.crossesBoundary) { out.blocks.push(OVER_BOUNDARY_MESSAGE); return out; }
  const cp = commonPropertyInfo(lot);
  if (cp) { out.warnings.push(cp.message); return out; }
  const unmet = checks.messages.filter((m) => m.kind === 'envelope');
  if (unmet.length) {
    out.setbackLines = unmet.map((m) => m.text);
    out.warnings.push(`${unmet.length === 1 ? '1 setback is' : `${unmet.length} setbacks are`} not met. ${out.setbackLines.join(' ')} The plan set will carry a "setbacks not met" note.`);
  }
  return out;
}

/** Throws ExportBlockedError for a hard case. Returns the gate result otherwise. */
export function assertExportable(project, type) {
  const g = exportGate(project, type);
  if (g.blocks.length) throw new ExportBlockedError(g.blocks[0]);
  return g;
}

/** Ask the person to confirm the warnings in the page. Resolves true to go on. Without a page (tests, server) it goes on. */
export async function confirmExportWarnings(warnings) {
  if (!warnings?.length || typeof document === 'undefined') return true;
  try {
    const { askConfirm } = await import('../ui/modal.js');
    return await askConfirm({ title: 'Before you export', message: warnings.join('\n\n'), confirmLabel: 'Export anyway', cancelLabel: 'Go back' });
  } catch { return true; }
}

/** The unmet setback lines for the plan set note ("Outside the indicative setback envelope by 1.20 m at the north boundary."), [] when none. */
export function unmetSetbackLines(project) {
  const lot = lotOf(project);
  if (!lot || commonPropertyInfo(lot)) return [];
  return lotChecks(project).messages.filter((m) => m.kind === 'envelope').map((m) => m.text.replace(/, check with council\.?$/, '.'));
}
