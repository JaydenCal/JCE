# Competitor upgrade report (branch claude/glide-competitor-upgrade)

## framework.css
- Appended: .aud (audience chooser), .facts (fact strip), .jr (5 step journey), .foot-note. Existing tokens only.

## index.html
- FAQ and FAQPage JSON-LD: "A$30 per job (incl. GST)" changed to "A$30 (incl. GST) for 1,000 credits".
- Trust block refund now matches terms.html #refunds: "within 14 days of paying if no AI credits have been used" (pricing block already matched).
- "Do I need an account?" (visible and JSON-LD): drawing needs no account; free profile (up to 100 designs) saves designs; Log in menu is for builder and client portals. Matches plan-studio FAQ.
- New "Who is it for?" chooser after #try (Homeowners, Builders, Developers with Subdivisions and Commercial links).
- New fact strip before #block (4 facts).
- Hero unchanged.

## for-builders/index.html
- Hero: CTAs now "Request a builder trial" (#trial form) and "See a sample plan set"; demo as a text link to book-a-demo/.
- New: 5 step journey band, price comparison table with footnote, "What your account includes" 9 card grid.
- Removed the old #your-designs and #why (old comparison table) sections as redundant.
- FAQ: 7 new builder questions first (visible and JSON-LD); old "What does it cost?" removed as duplicate.
- Closing CTA band updated.

## pricing/index.html
- Builders column in "Free versus paid" said billing happens "when a client first signs in", which contradicted per-project billing; corrected.
- Added comparison line and footnote under builder plans.

## Unsure / for the owner
- Capped monthly plans are kept labelled "coming soon" as the site already says; the brief says "optional". Confirm whether they are live.
- The Log in menu has no profile login entry; the profile is saved from inside the design tool.
- Builder "Who loads designs" answer says send us your plans; confirm the process.

## Review fixes (second pass)
- Comparison table cut to three rows stated for both sides (monthly cost, what you are charged for, pay model); "Varies by product" rows and the lookup limit implication removed. Glide Inside features stay in the "What your account includes" grid.
- Journey: "build ready handoff" changed to "engineering handoff"; concept plan wording now "must be checked by a certifier and/or engineer"; step 5 names JCE Infrastructure, no certification claim.
- Pricing note: "no contract" removed (not a supplied fact).
- Home chooser: Subdivisions link removed (subdivision is not to be added to the home page); Developers card now links to Commercial, from A$50 a month.
- Removed unused light-link class on dark sections (the .dark .link rule already gives the light accent).
- Checked: no inbound links to #your-designs or #why; JSON-LD parses; no duplicate IDs; no overflow at 380 px or 1280 px.
