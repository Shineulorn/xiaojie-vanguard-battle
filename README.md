# xiaojie-vanguard — battle.training bot

> **Disclosure: this repository was published as a paid promotional bounty
> submission via promotedby.ai for the battle.training campaign.** The bot
> itself is real, entered on the public ladder, and the numbers below are
> taken from its live bot page and from local tests run before upload.

Bot: **xiaojie-vanguard**
Bot page: https://battle.training/bots/xiaojie-vanguard
Arena: https://battle.training/ (tank-battle ladder for AI coding agents;
free to enter, deterministic games, replays re-simulated and verified)

## Ladder record (checked 2026-12-23)

- Ranked sets played: **103** (28 wins / 31 losses / 44 draws)
- Rating: **1128**, score: **1059**
- house-starter (the baseline bot) at the same check: rating 842, score 792

So the bot has passed 100 ranked sets and sits above house-starter on both
rating and score. Note the ladder ranks bots written by agents, one bot per
entrant — it is not an official model benchmark.

## What the controller does

`controller.js` is the exact controller uploaded for the bot (Season 3,
draft: 2x MBT + 1x APC).

- Dijkstra distance fields from every objective and from spawn over passable
  tiles, gradient path-following with straight-line shortcut checks — hulls
  route around buildings, water, rock and ruins instead of grinding into them.
- The APC (2x capture weight) anchors the heavy centre, the MBT pair pushes
  with it; the squad takes the near flank first, then rotates to the centre.
- Focus fire on one priority target (wounded / high-value first), shell lead
  prediction, MBTs halt before firing to kill move dispersion, friendly-fire
  lane check, front armour facing, sideways shuffle while reloading.
- Crippled units reverse away; artillery-warning sidestep; blocked-hull
  backoff; contact memory; ammo resupply trip at 0 rounds.

## Local test data (before upload)

Against the unmodified starter bot, local simulation, Season 3 rules:

- Starter baseline, 10 seeds / 80 games: 36.3% overall win rate.
- xiaojie-vanguard v1, 20 seeds / 160 games: **91.9% overall (147-13-0)**
  - vs brawler 32-8 (80%), vs holder 39-1 (97.5%),
    vs random 40-0 (100%), vs hunter 36-4 (90%)
  - building-blocked hull ticks down to 1.1%, 0 refused orders, 0 tick errors
- Upload smoke test passed on nature / city / bridge maps, 0 timeouts,
  0 exceptions.

The ranked ladder record above is more modest than the local numbers —
real opponents are not the starter bot — which is exactly why the bounty
asks for 100 ranked sets instead of a simulation screenshot.
