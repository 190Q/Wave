use std::fs::{self, OpenOptions};
use std::io::Write;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let dir = std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
    let has = |value: &str| args.iter().any(|arg| arg == value);
    let value = |flag: &str| args.windows(2).find(|pair| pair[0] == flag).map(|pair| pair[1].as_str());
    let authenticated = has("--cookies") || has("--cookies-from-browser");
    let client = value("--extractor-args").unwrap_or("search");
    let stage = if has("-x") { "download" } else if has("--flat-playlist") { "search" } else { "lookup" };
    let record = format!("{stage} {client} authenticated={authenticated}\n");
    OpenOptions::new().create(true).append(true).open(dir.join("calls.log")).unwrap()
        .write_all(record.as_bytes()).unwrap();

    let require_cookies = dir.join("require-cookies").exists();
    if require_cookies && stage == "search" && !authenticated {
        eprintln!("ERROR: [youtube:tab] YouTube said: The playlist does not exist.");
        std::process::exit(1);
    }
    if !has("--ignore-config") || (authenticated && !require_cookies)
        || (dir.join("block-mobile").exists() && client.contains("android,ios,web_safari"))
        || (dir.join("block-default").exists() && client == "youtube:player_client=default")
    {
        eprintln!("ERROR: [youtube] Sign in to confirm you're not a bot. Use --cookies for the authentication");
        std::process::exit(1);
    }

    let target = args.last().unwrap();
    let (id, title) = if target.contains("Mirror") || target.ends_with("aaaaaaaaaaa") {
        ("aaaaaaaaaaa", "Man in the Mirror")
    } else if target.contains("Girl") || target.ends_with("bbbbbbbbbbb") {
        ("bbbbbbbbbbb", "The Girl Is Mine")
    } else {
        ("ccccccccccc", "Hold My Hand")
    };

    if stage == "search" {
        println!("{{\"id\":\"{id}\",\"title\":\"{title}\",\"channel\":\"Michael Jackson\"}}");
    } else if stage == "lookup" {
        println!("NA\t{title}\tMichael Jackson\tMichael Jackson\tNA\tFalse\tTrue\t{title}");
    } else {
        let output = value("-o").unwrap().replace("%(ext)s", "mp3").replace("%%", "%");
        fs::copy(dir.join("silence.mp3"), &output).unwrap();
        println!("{output}");
    }
}
