// What the proposed building on a site plan is called: a shed, another catalogue building, or a dwelling. A shed design must never read "PROPOSED DWELLING".

const SHED_NAME = /\b(sheds?|garages?|carports?|barns?|workshops?|outbuildings?)\b/i;

/** 'shed' | 'building' | 'dwelling' for the project's placed design. */
export function buildingKind(project) {
  const names = [project?.placedHouse?.name, project?.titleBlock?.projectName, project?.name].filter(Boolean).join(' ');
  const levels = project?.levels || [];
  const hint = levels.some((l) => l.roof?.catalogue);
  const cat = levels.some((l) => (l.walls || []).some((w) => w.bldg));
  const catShed = levels.some((l) => /shed|carport|garage/.test(l.roof?.catalogue?.buildingType || ''));
  if (project?.type === 'shed' || catShed || SHED_NAME.test(names) || ((project?.commercial?.buildings || []).length && project.commercial.buildings.every((b) => /shed|carport|garage/.test(b.type)))) return 'shed';
  if (cat || hint || project?.type === 'commercial') return 'building';
  return 'dwelling';
}

/** 'SHED' | 'BUILDING' | 'DWELLING' (upper case, for call outs). */
export const buildingNoun = (project) => buildingKind(project).toUpperCase();
/** 'shed' | 'building' | 'house' (lower case, for notes). */
export const buildingWord = (project) => ({ shed: 'shed', building: 'building', dwelling: 'house' })[buildingKind(project)];
