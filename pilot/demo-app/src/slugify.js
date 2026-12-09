/**
 * Turns a title into a URL slug: lowercase ASCII letters and digits separated by single hyphens,
 * without accents and without hyphens at either end.
 */
export function slugify(text) {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
