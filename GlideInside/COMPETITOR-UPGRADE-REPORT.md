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

## Fable review (final pass, 04/12/2026)

### Changes asked for by the owner
- Builder Starter (A$119), Pro (A$219) and Teams (A$419) are now marked Available on for-builders and pricing, in both FAQs, the JSON-LD, trial-terms.html and the cost calculator text (framework.js). Commercial Pro and Team stay "coming soon".
- Plan buttons were mailto links labelled "Coming soon, contact us". They now read "Ask for this plan" and go to the trial request form (for-builders/#trial, or ?plan=Starter|Pro|Teams from pricing) with the plan preselected. The plan is sent in the existing optional howHeard field and the postcodes in the existing optional region field of /portal/trial-request. No app code changed.
- For builders reworked around lead generation: new #leads section directly under the hero (areas by postcode, first in, best dressed; 75% of builder fees back into Google and Meta advertising; the two way relationship with JCE Infrastructure stated as a hope, not a condition), new FAQ "Where do leads come from and where does my money go?" in the page and JSON-LD, matching lines on pricing and both home Builders cards. No lead numbers, exclusivity or outcomes are promised.

### Found and fixed
- Comparison mixed GST bases. The subscription range is now also shown incl. GST (A$214.50 to A$544.50), with a note that a project and an address lookup are different units. Heading no longer says "not per month" now that monthly plans exist.
- Pricing end banner said "Pay when you export", which contradicted free exports. Now "Download your plans free".
- Break-even lines checked: 6 x 20 = 120 > 119; 11 x 20 = 220 > 219; Pro beats Starter from 16 (15 is a tie at 219); Teams beats Pro from 31; per job 11.90, 10.95 and 10.475 (shown as "about A$10.48"). "Well under pay per job" replaced with the figure (A$620).
- Unverifiable claims removed: "Faster consults", "cost a building business hours on every enquiry", "Consults run for hours", "usually within one business day" (now "aim to reply", as trial-terms says), and "Most siting tools stop at contour lines" on the home page.
- Duplicate trial form in the How it works section removed; trial CTAs unified as "Request a builder trial" (it is approved, not instant); "Book a demo" buttons now "Request a demo"; duplicate pay per job card removed from the builder plan grid.
- FAQ JSON-LD on all three pages regenerated from the visible answers (pricing was missing a question and had drifted). Plan offers added to the builder SoftwareApplication JSON-LD.
- trial-terms.html: plans available, "No monthly fee" qualified, homeowner enquiry paragraph added, date updated. terms.html and trial-terms.html: "#builder-access" pointed at an anchor that does not exist on those pages, now "./#builder-access".
- FAQ said "trial below" when the form is above. DCP count and fallback codes added to the lot data answer. No liability for council submissions stated in the accuracy answer.
- Checked clean: no "compliant", no em or en dashes, no US spelling, no competitor names, home hero byte identical to release-7b, one h1 per page, no heading jumps, no duplicate IDs, every internal link and anchor resolves, JSON-LD parses, no horizontal overflow at 360, 390, 768, 1024 and 1440 px, contrast on the new components passes AA.

### For the owner to decide
- "Registered engineer / registered engineering firm" for JCE is used on a site that covers Queensland. Confirm the registration this refers to stands up in both states.
- The 75% advertising statement must be able to be shown from the books each month.
- The portal billing tab (not touched) still describes monthly plans as coming soon, and plan billing is manual until it is automated.
- Home page still carries the older "Planning a subdivision?" link in the Builders and developers strip and the footer. Left as is because it predates this branch.
- book-a-demo/ still promises "20 minutes" and asks for a preferred day; the footer link still reads "Book a demo" site wide.
- Older feature claims on for-builders (33 building types, Zapier, site cost estimator) were not verified against the app.

Screenshots: /home/claude/shots/fable/ (page-width.png full pages, plus section crops).
