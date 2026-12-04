// The Driveway switch: project.site.drivewayOff (true = no driveway or crossover anywhere: plan, 3D, plan sets, quantities, cost).
// Default ON (the field is absent). Kept in its own file so lotplan.js and pavedways.js can both read it without importing each other.

/** True when the person switched the driveway off for this design. */
export const drivewaysOff = (project) => project?.site?.drivewayOff === true;

/** Switch the driveway on or off on a project (mutates it). ON removes the field, so older projects and saved designs are unchanged. */
export function setDrivewaysOff(project, off) {
  if (!project) return false;
  project.site = project.site || {};
  if (off) project.site.drivewayOff = true; else delete project.site.drivewayOff;
  return drivewaysOff(project);
}
