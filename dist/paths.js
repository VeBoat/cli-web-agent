import path from 'node:path';
import { fileURLToPath } from 'node:url';
/** 项目根目录：src/paths.ts 与 dist/paths.js 的上一级都是项目根。 */
export const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const PRESETS_DIR = path.join(PROJECT_ROOT, 'presets');
export const PROFILES_DIR = path.join(PROJECT_ROOT, 'profiles');
export const DEFAULT_PROFILE = path.join(PROFILES_DIR, 'default.yml');
export const VERSION = '2.0.0';
//# sourceMappingURL=paths.js.map