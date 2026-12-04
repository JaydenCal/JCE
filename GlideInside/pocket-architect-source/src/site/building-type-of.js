// The building type of the placed design, for the building type setback rules (see building-type.js).


/** 'dwelling' | 'secondary_dwelling' | 'outbuilding': a granny flat is a secondary dwelling, a shed or garage an outbuilding. */
// Same shed test as premium/exporters/eng/building-kind.js buildingKind (copied: the exporters must stay out of the static import graph, tests/premium.test.mjs)
const SHED_NAME = /\b(sheds?|garages?|carports?|barns?|workshops?|outbuildings?)\b/i;
function isShed(project) {
  const names = [project?.placedHouse?.name, project?.titleBlock?.projectName, project?.name].filter(Boolean).join(' ');
  const catShed = (project?.levels || []).some((l) => /shed|carport|garage/.test(l.roof?.catalogue?.buildingType || ''));
  return project?.type === 'shed' || catShed || SHED_NAME.test(names) || ((project?.commercial?.buildings || []).length && project.commercial.buildings.every((b) => /shed|carport|garage/.test(b.type)));
}

// Same test as granny-sizes.js isGrannyDesign (copied so this file does not import the model ops, which import the fit code)
const isGrannyDesign = (project) => /granny/i.test(`${project?.placedHouse?.id || ''} ${project?.placedHouse?.name || ''} ${project?.name || ''}`);

export function buildingTypeOf(project) {
  if (!project || project.mode === 'commercial') return 'dwelling';
  if (project.designType === 'granny_flat' || isGrannyDesign(project)) return 'secondary_dwelling';
  if (project.designType === 'shed') return 'outbuilding';
  if (isShed(project)) return 'outbuilding';
  return 'dwelling';
}

