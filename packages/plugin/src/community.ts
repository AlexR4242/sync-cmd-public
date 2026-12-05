declare const __SYNCCMD_COMMUNITY__: boolean | undefined;

/**
 * Сборка для официального каталога плагинов Obsidian (`--community` / `SYNCCMD_COMMUNITY=1`).
 * В этом режиме отключается selfUpdate через синхронизацию (требование ревью Obsidian Community).
 */
export const IS_COMMUNITY_BUILD: boolean =
  typeof __SYNCCMD_COMMUNITY__ !== 'undefined' ? Boolean(__SYNCCMD_COMMUNITY__) : false;
