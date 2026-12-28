/** Shared ribbon silhouette for the toolbar and the paragraph gutter. */
export const ribbon = 'M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16l-7-4.5Z'

/** Create the paragraph action in the same document as its virtualized row.
 * @param doc - document owning the Chat occurrence.
 * @returns Decorative ribbon with an inset plus. The button supplies its accessible name.
 */
export function addBookmarkGlyph(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = doc.createElementNS(ns, 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '18')
  svg.setAttribute('height', '18')
  const path = doc.createElementNS(ns, 'path')
  path.setAttribute('d', `${ribbon} M9 9.75h6 M12 6.75v6`)
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.8')
  path.setAttribute('stroke-linejoin', 'round')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('fill', 'none')
  svg.append(path)
  return svg
}
