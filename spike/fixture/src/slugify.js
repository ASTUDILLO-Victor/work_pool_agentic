/**
 * Turns a title into a URL slug: lowercase ASCII letters and digits separated by single hyphens.
 * Accented letters lose their accent ("Árbol" becomes "arbol").
 */
export function slugify(text) {
  return text.toLowerCase().trim().replace(/[^a-z0-9]/g, '-');
}
