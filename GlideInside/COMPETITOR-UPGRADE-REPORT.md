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
- Comparison cells for "typical" software on designs, branding, portal and handoff say "Varies by product" because no competitor facts were supplied.
- "Charged per new project, not per address lookup" is inferred from per project billing.
- The Log in menu has no profile login entry; the profile is saved from inside the design tool.
- Builder "Who loads designs" answer says send us your plans; confirm the process.
