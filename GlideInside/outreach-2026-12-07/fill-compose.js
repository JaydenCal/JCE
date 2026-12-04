// Run in the Roundcube compose tab AFTER the 4 images and 2 PDFs are attached.
// Set BCC to the batch addresses (comma separated) before running.
// Images are embedded as data URIs (Roundcube turns them into inline cid images on send),
// then the 4 image attachments are removed so only the 2 PDFs remain as attachments.
const BCC = '__BCC__';
const W = ms => new Promise(r => setTimeout(r, ms));
await W(4000);
const att = rcmail.env.attachments;
const idOf = n => Object.keys(att).find(k => att[k].name === n);
const u = n => rcmail.url('display-attachment', { _file: idOf(n), _id: rcmail.env.compose_id });
const data = async n => { const b = await fetch(u(n), { credentials: 'include' }).then(r => r.blob()); return await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(b); }); };
const D = {};
for (const n of ['glide-inside-house-site-plan-layout.jpg', 'glide-inside-house-floor-plan.jpg', 'glide-inside-site-plan.jpg', 'glide-inside-logo.png']) D[n] = await data(n);
const P = t => '<p style="margin:0 0 14px;">' + t + '</p>';
const IMG = (n, alt) => '<img src="' + D[n] + '" width="620" alt="' + alt + '" style="display:block;width:100%;max-width:620px;height:auto;border:1px solid #e4e0d8;margin:0 0 14px;">';
const L = '<div style="padding-bottom:3px;font-family:Arial,Helvetica,sans-serif;font-size:9px;color:#a3a097;"><b>';
const V = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#262624;"><b>';
const sig = '<table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;background:#ffffff;color:#2a2a28;"><tr><td style="width:4px;background:#b8893a;line-height:0;font-size:0;">&nbsp;</td><td style="width:20px;line-height:0;font-size:0;">&nbsp;</td><td style="vertical-align:middle;padding:4px 0;"><img src="' + D['glide-inside-logo.png'] + '" width="150" alt="Glide Inside" style="display:block;width:150px;height:auto;"></td><td style="width:24px;line-height:0;font-size:0;">&nbsp;</td><td style="border-left:1px solid #e4e0d8;padding-left:24px;vertical-align:middle;"><div style="font-family:Arial,Helvetica,sans-serif;font-size:21px;line-height:1.1;color:#262624;"><b>Jayden Callen</b></div><div style="padding-top:5px;font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#b08a44;"><b>Director &nbsp;&middot;&nbsp; Glide Inside</b></div><table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin-top:13px;"><tr><td style="padding-right:26px;vertical-align:top;">' + L + 'Phone</b></div>' + V + '0477 207 027</b></div></td><td style="padding-right:26px;vertical-align:top;">' + L + 'Web</b></div><div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;"><a href="https://glideinside.com.au" style="color:#262624;text-decoration:none;"><b>glideinside.com.au</b></a></div></td><td style="vertical-align:top;">' + L + 'ABN</b></div>' + V + '11 549 431 925</b></div></td></tr></table></td></tr></table>';
const body = '<div style="max-width:640px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#222222;">'
  + P('Hi,')
  + P('Following up on my email from a couple of weeks ago about Glide Inside.')
  + P("Quick update on where it's at. A fair few homeowners are now using it to sketch up granny flats, sheds and houses on their own blocks, around 1,300 last month. To download their plans they leave their name and email. If they're in your area, it shows them your designs, and we'll pass their details through to you as leads at the end of each week.")
  + P("Most of what builders pay, about 75%, goes back into ads to bring more of those people through. To be honest, my angle is the engineering. I also run JCE Infrastructure, and if it helps you win a few jobs, I'd hope you'd think of us for that side of things. No strings attached.")
  + P("I've attached a couple of plan sets it put out for a block in Ripley, and pasted a few pages below so you can see what they look like.")
  + IMG('glide-inside-house-site-plan-layout.jpg', 'House site plan with internal layout')
  + IMG('glide-inside-house-floor-plan.jpg', 'House ground floor plan')
  + IMG('glide-inside-site-plan.jpg', 'Granny flat site plan with internal layout')
  + P("There's a free trial if you want to have a play, and I'm happy to drop in or jump on a quick Teams call.")
  + '<p style="margin:0 0 18px;">Cheers,</p>' + sig
  + '<p style="margin:22px 0 0;font-size:11px;color:#a3a097;">Reply "stop" if you\'d rather not hear from me again.</p></div>';
rcmail.command('toggle-editor', { id: 'composebody', html: true }); await W(2500);
const ed = tinymce.get('composebody'); ed.setContent(body); await W(1500);
for (const n of Object.keys(D)) { const id = idOf(n); rcmail.http_post('remove-attachment', { _id: rcmail.env.compose_id, _file: id }); rcmail.remove_from_attachment_list(id); await W(400); }
document.querySelector('#compose-subject').value = 'Following up on Glide Inside';
const to = document.querySelector('#_to'); to.value = 'jayden@glideinside.com.au'; $(to).trigger('change');
const bcc = document.querySelector('#_bcc'); bcc.value = BCC; $(bcc).trigger('change');
await W(2500);
const h = ed.getContent();
JSON.stringify({ attachments: Object.values(rcmail.env.attachments).map(a => a.name), inlineImages: [...h.matchAll(/src="data:image/g)].length, bccCount: BCC.split(',').length });
