# Learned forms and controls

The runner keeps one small map for each F&O environment at `<KB_DIR>/pages-<F&O host>.json` (default folder `knowledge`). It learns only from pages on that host. A `pages.json` from an earlier version is left where it is and no longer read, so each environment learns again from its next runs. The map stores F&O form captions/menu items, stable control locators, basic success/failure counts, and short form notes. It does not store typed business values.

The map helps open forms directly and reuse `data-dyn-controlname` targets. It is offered as untrusted hints: test steps, current page evidence, and guardrails still govern execution. Unreliable controls are dropped. Disable it with `AGENT_LEARN_PAGES=false` or remove the file of an environment to reset it.

General knowledge-base retrieval, recipes, feedback ranking, pruning, retry learning, recorded-code replay, and Playwright export have been removed. Legacy `kb.json` and `replays.json` files are left untouched for rollback and are no longer read. Values recorded during a case appear in that case's report and remain within the case.

Treat the form map and reports as environment data. Do not commit or share them indiscriminately.
