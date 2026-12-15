/**
 * XP award tuning, kept in one place so a playtest can adjust it without
 * touching the systems that grant it.
 *
 * Weights follow the design: harvest < craft < kill. Kill XP already flows
 * through XpOrb drops from mobs, so it is not listed here.
 */

/** XP for breaking a registered block in survival. */
export const XP_PER_BLOCK_HARVEST = 1;

/**
 * XP for completing a craft in survival.
 *
 * TODO(anti-grind): the design caps crafting XP to the first N crafts of a
 * recipe per day. Not implemented yet - revisit once a day counter is
 * available.
 */
export const XP_PER_CRAFT = 5;
