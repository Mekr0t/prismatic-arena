# Set 19 comp review · 19.2b

These are manual review cases from the EMEA Master+ centroid list on 22 December 2026. IDs refer to local comp_lines at review time. Recheck the boards after elections. Use these as evaluation cases and keep the IDs out of production rules.

## Expected families

| Lines | Observation |
|---|---|
| 744, 764, 1047, 830 | True Damage Amumu Senna. Target 3★ Senna and Amumu with five True Damage. Early eliminations and fully capped boards represent the same plan. |
| 746, 757 | Likely same family. Inspect individual boards. |
| 730, 749, 920 | Early elimination and capped versions of one plan. |
| 756, 763 | Gu Feng Xayah carry and Wukong tank. Secondary item holders depend on upgrades found. |
| 750, 771, 800 | Same family. Check for Double Trouble before merging duplicate-heavy boards. |
| 729, 751, 759, 760, 774, 775 | Draven reroll. Check interchangeable slots and pairs. Recheck 766 separately because its current profile is Graves / Kayle. |

For True Damage, check level 7 reroll boards with Kennen, Ekko, Senna, Amumu, Qiyana, Yasuo and ideally Yone. Unlocked Akali can replace Qiyana or Kennen. Expect the five-unit breakpoint even when individual slots rotate. Check whether 1047 showing four is an aggregation artifact. Later boards add Miss Fortune and Xayah. K'Sante is flexible and should not name 764.

## Controls and unresolved cases

- 724 is a positive control for a fast level 8 build. Consider Rell or Zeri as additional options. Show level 9 additions separately from interchangeable level 8 slots.
- 726 and 737 should stay separate. Check whether Gnar enables Pentakill 3 in 726 and why the list and detail disagree. Twisted Fate is a level 9 addition here.
- 737 should show Gnar, Olaf, Braum, Draven, Zac, Vayne, Yorick and Twisted Fate at level 8, then Pyke at 9. Review Yorick as main tank. Zac can give way to 2★ Vi. Investigate why a main tank is also presented as flex.
- 727 is a second positive control.
- 738 and 741 may share Pentakill 7. Review emblem holders and individual games before deciding. 741 is a valid Locke emblem setup. Its switch between main and niche is a separate visibility question.

## Evaluation

Compare level, elimination round, traits, equipped units and upgrades within each family. A player eliminated before reaching the target board may never have had a chance to buy the last units. Separate substitutions from extra slots at higher levels. Validate both split and merge errors on individual matches. The initial quick review found no clear overmerge and did not rule it out.

## Follow-up evidence

Local patch ID 124298, 22 December 2026, Master+ participants assigned to the listed lines. Counts are final boards, including losses. Item counts below use raw item slots. Re-election can change memberships and names. The database cannot show the order of rolls, units on benches or the player's intent.

### Pool adaptations and progression

- Pool 744, 764 and 830 as Senna reroll. 582 boards averaged 4.28. Retired 1047 contributes no extra rows. Amumu is the preferred three-star tank, but an upgraded Ekko can cover the role. A competing three-star Amumu appeared on another final board in 14/418, 15/109 and 18/55 cases respectively. Competition is one possible explanation alongside early Senna and Ekko upgrades or insufficient gold. A successful Amumu upgrade can itself limit opponents, so avoid causal claims.
- Pool the six Draven lines above. Of 2,498 boards, 2,447 fielded Braum, Draven and Kai'Sa. Draven reached three stars on 1,998. Compare linked swaps such as Swain with Illaoi versus Gragas with Yorick. Allow other combinations and temporary tanks. A shared trio alone would also catch 41/445 boards from Vayne line 737.
- Evaluate 733 → 765 as Aphelios progression after unlock. Mean levels were 8.76 and 9.16. Verify individual boards before generalizing the transition.

### Keep build choices distinguishable

- Separate 726 and 737 within Vayne. Graves held at least three items on 2,608/3,018 versus 2/445. Also preserve 725 vs 735 (Ahri with Yuumi or Alune) and 731 vs 734 (different supporting units around Jinx and Shyvana).
- Distinguish 724 from 741. Within 741 at level 8 with seven or more Pentakill, 56/93 boards with a visible Pentakill emblem fielded both Locke and Swain, versus 2/40 without. All 40 without fielded the seven native units. Only 156/385 boards in the full line had the emblem on Locke. Evaluate the +1 condition on individual boards.
- No participant augment rows were available for the reviewed sample. Test He's Electric (Kennen carry), Double Trouble (paired copies) and Dig on This (Jazz) as possible exceptions. Check itemization, duplicate patterns and recurring supporting units together. Leave the augment unconfirmed when inferred. Include ordinary duplicate boards and four-star upgrades as negative controls.
## Hero augment review and reroll controls

For Master+ evaluation, pool unfinished level 7 rerolls with successful ones when the board and equipped carry support the same plan. Do not require a three-star carry to assign a reroll. Defer special handling of transition boards and accidental True Damage cashout deaths.

Offline replay of patch 124298 used 37,248 Master+ ranked boards after the minimum board size filter. Match each eligible three-star copy against the 24 standard damage items from set 17 mapped to set 19 Riot IDs. Require at least two on that copy. Exclude random rolls from Thief's Gloves via completedBuild. Counts are candidates per champion, not confirmed augments. Radiant items and artifacts were outside this first pass.

| Champion | Augment | Raw | Excluding glove rolls |
|---|---|---:|---:|
| Annie | Tibbers! I Can't See the Stage | 51 | 49 |
| Elise | Bite Marks | 24 | 21 |
| Sett | Punch Line | 37 | 36 |
| Olaf | Axe Crescendo | 36 | 35 |
| Lillia | Dancin' n' Prancin' | 158 | 41 |
| Renekton | Lifeguard on Duty | 166 | 164 |
| Kennen | He's Electric | 178 | 73 |

Kennen candidates occurred on 19/21 boards in 974 and 43/2,299 in 727. Inspect 727 at board level before any split.

The expanded pool contains 24 standard items, their 24 radiant versions and all 32 artifacts. In the fixed sample, 428 distinct boards met the rule before the patch exception. The 19.2b Renekton build with two Adaptive Helms and Hand of Justice also occurs without Lifeguard on Duty. Excluding that exact combination on this patch left 368 boards. Replaying with patch 19.3 restored all 60 excluded cases.

Migration 0030 stores the inferred hero unit for the list and detail. Election uses all Master+ members of each line as the denominator, including misses. A champion must qualify on at least 50% by default. This tag does not change centroid assignments.
