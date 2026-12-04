// Where the ground levels on a sheet came from, for the lot label and the site data block (pure, Node compatible).
//   1 m LiDAR (set by the server at PDF export):  data block "Levels: NSW LiDAR 1 m DEM (Grafton 2010)", no lot label.
//   anything else for an NSW lot with ground data: data block and a black lot label "LEVELS: NSW 5 m DEM (no LiDAR available), indicative only".
// The source rides in site.lot.provenance.elevation.elevationSource, so the browser and the server PDF builds print the same words.

export const FALLBACK_TEXT = 'NSW 5 m DEM (no LiDAR available), indicative only';

export function levelsSource(lot) {
  if (!lot?.terrain || lot.state !== 'NSW') return null;
  const es = lot.provenance?.elevation?.elevationSource;
  // kv rows are split because the data block truncates a value that is wider than its column: read together they say "Levels: NSW LiDAR 1 m DEM (Grafton 2010)".
  if (es?.kind === 'lidar-1m') return { lidar: true, kv: [['Levels', 'NSW LiDAR 1 m DEM'], ['', `(${es.label})`]], label: null };
  // Two rows, not three: a third row pushed the C100 legend off the builder title strip (it no longer fitted under the notes).
  return { lidar: false, kv: [['Levels', 'NSW 5 m DEM (no LiDAR'], ['', 'available), indicative only']], label: `LEVELS: ${FALLBACK_TEXT}` };
}
