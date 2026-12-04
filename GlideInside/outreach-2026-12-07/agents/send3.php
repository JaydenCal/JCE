<?php
// Glide Inside agent and developer follow-up sender (Tue 08/12/2026). Runs from cron every minute:
//   /usr/local/bin/php -q /home/glideins/gi_agents/send2.php >> /home/glideins/gi_agents/cron_output.txt 2>&1
// Sends at most one email per run, once its SendAt (Sydney time) has passed, weekdays 8:30 to 17:30, at least 90 s apart.
// Each email goes to one recipient only (no Bcc), with the inline images and the PDF attachments in attach/.
// sent_log.csv: nothing in it is sent again. STOP.txt pauses. do_not_send.txt here AND ../gi_outreach/do_not_send.txt are honoured.
// TEST.txt: sends one copy to jayden@glideinside.com.au, then renames TEST.txt.

date_default_timezone_set('Australia/Sydney');
$dir = __DIR__;
$FROM = 'jayden@glideinside.com.au';
$FROM_NAME = 'Jayden Callen';
$SUBJECT_TPL = '{Business}, got a block worth a look?';
$MIN_GAP = 90;

$lock = fopen("$dir/.lock", 'c');
if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) exit;
if (file_exists("$dir/STOP.txt")) exit;

$log = "$dir/sent_log.csv";
if (!file_exists($log)) file_put_contents($log, "Time,ID,To,Status,Detail\n");
function logline($id, $to, $status, $detail) {
    global $log; $f = fopen($log, 'a'); fputcsv($f, [date('d/m/Y H:i:s'), $id, $to, $status, $detail]); fclose($f);
}

function build_and_send($to, $business = 'Glide Inside') {
    global $dir, $FROM, $FROM_NAME, $SUBJECT_TPL;
    $SUBJECT = str_replace('{Business}', $business, $SUBJECT_TPL);
    $eol = "\r\n";
    $txt = file_get_contents("$dir/email.txt");
    $html = file_get_contents("$dir/email.html");
    if ($txt === false || $html === false) throw new Exception('email file missing');
    $bm = 'mix_' . bin2hex(random_bytes(8));
    $b1 = 'alt_' . bin2hex(random_bytes(8));
    $b2 = 'rel_' . bin2hex(random_bytes(8));
    $body = "--$bm$eol" . "Content-Type: multipart/alternative; boundary=\"$b1\"$eol$eol" .
        "--$b1$eol" . "Content-Type: text/plain; charset=UTF-8$eol" . "Content-Transfer-Encoding: base64$eol$eol" .
        chunk_split(base64_encode($txt), 76, $eol) .
        "--$b1$eol" . "Content-Type: multipart/related; boundary=\"$b2\"$eol$eol" .
        "--$b2$eol" . "Content-Type: text/html; charset=UTF-8$eol" . "Content-Transfer-Encoding: base64$eol$eol" .
        chunk_split(base64_encode($html), 76, $eol);
    foreach (glob("$dir/images/*.jpg") as $path) {
        $img = basename($path); $cid = pathinfo($img, PATHINFO_FILENAME);
        $body .= "--$b2$eol" . "Content-Type: image/jpeg; name=\"$img\"$eol" . "Content-Transfer-Encoding: base64$eol" .
            "Content-ID: <$cid>$eol" . "Content-Disposition: inline; filename=\"$img\"$eol$eol" .
            chunk_split(base64_encode(file_get_contents($path)), 76, $eol);
    }
    $body .= "--$b2--$eol--$b1--$eol";
    foreach (glob("$dir/attach/*.pdf") as $path) {
        $name = basename($path);
        $body .= "--$bm$eol" . "Content-Type: application/pdf; name=\"$name\"$eol" . "Content-Transfer-Encoding: base64$eol" .
            "Content-Disposition: attachment; filename=\"$name\"$eol$eol" .
            chunk_split(base64_encode(file_get_contents($path)), 76, $eol);
    }
    $body .= "--$bm--$eol";
    $headers = "From: $FROM_NAME <$FROM>$eol" . "Reply-To: $FROM$eol" .
        "Message-ID: <" . bin2hex(random_bytes(12)) . "@glideinside.com.au>$eol" .
        "List-Unsubscribe: <mailto:$FROM?subject=unsubscribe>$eol" .
        "MIME-Version: 1.0$eol" . "Content-Type: multipart/mixed; boundary=\"$bm\"";
    if (!mail($to, $SUBJECT, $body, $headers, "-f$FROM")) throw new Exception('mail() returned false');
}

if (file_exists("$dir/TEST.txt")) {
    try { build_and_send($FROM); logline('TEST', $FROM, 'sent', ''); } catch (Exception $e) { logline('TEST', $FROM, 'error', $e->getMessage()); }
    rename("$dir/TEST.txt", "$dir/TEST_done_" . date('Ymd_His') . ".txt");
    exit;
}

$dow = (int)date('N'); $hm = (int)date('Hi');
if ($dow > 5 || $hm < 830 || $hm > 1600) exit;

$sent = []; $last = 0;
$f = fopen($log, 'r'); fgetcsv($f);
while (($r = fgetcsv($f)) !== false) {
    if (count($r) < 4) continue;
    if ($r[3] === 'sent' || $r[3] === 'skipped') $sent[$r[1]] = true;
    if ($r[3] === 'sent') { $t = DateTime::createFromFormat('d/m/Y H:i:s', $r[0]); if ($t) $last = max($last, $t->getTimestamp()); }
}
fclose($f);
if (time() - $last < $MIN_GAP) exit;

$skip = [];
foreach (["$dir/do_not_send.txt", "$dir/../gi_outreach/do_not_send.txt", "$dir/../gi_followup/do_not_send_agents_extra.txt"] as $p) {
    if (file_exists($p)) foreach (file($p) as $l) { $l = strtolower(trim($l)); if ($l !== '') $skip[] = $l; }
}

$f = fopen("$dir/schedule.csv", 'r'); $h = fgetcsv($f);
while (($r = fgetcsv($f)) !== false) {
    if (count($r) != count($h)) continue;
    $row = array_combine($h, $r);
    if (isset($sent[$row['ID']])) continue;
    $at = DateTime::createFromFormat('d/m/Y H:i', $row['SendAt']);
    if (!$at || $at->getTimestamp() > time()) break;
    $to = strtolower(trim($row['To']));
    $dom = substr($to, strpos($to, '@'));
    if (in_array($to, $skip) || in_array($dom, $skip)) { logline($row['ID'], $to, 'skipped', 'do_not_send'); continue; }
    try { build_and_send($to, $row['Business']); logline($row['ID'], $to, 'sent', ''); } catch (Exception $e) { logline($row['ID'], $to, 'error', $e->getMessage()); }
    break;
}
fclose($f);
