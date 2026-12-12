use std::{collections::{HashMap, HashSet}, env, fs, time::Instant};

struct Candidate<'a> {
    id: &'a str, position: &'a str, trip: &'a str, route: &'a str,
    start: &'a str, date: &'a str, stop: &'a str,
}
struct Query<'a> { trip: &'a str, route: &'a str, start: &'a str, date: &'a str, stop: &'a str }
type Match<'a> = (&'static str, Option<&'a str>);

fn resolve<'a>(mut matches: impl Iterator<Item=&'a str>, label: &'static str) -> Option<Match<'a>> {
    let first=matches.next()?;
    if matches.next().is_some() {Some(("ambiguous",None))} else {Some((label,Some(first)))}
}
fn within<'a>(candidates: &[&Candidate<'a>], q: &Query<'_>, position: &str) -> Option<Match<'a>> {
    let applicable = |c: &&&Candidate<'a>| c.position == position && (c.date == "-" || c.date == q.date);
    if q.trip != "-" {
        let exact: Vec<_> = candidates.iter().filter(applicable).filter(|c| c.trip == q.trip).copied().collect();
        if let Some(result) = resolve(exact.into_iter().map(|c|c.id), if position=="active" {"active-exact-trip"} else {"previous-exact-trip"}) {
            return Some(result);
        }
    }
    if q.route=="-" || q.start=="-" {return None;}
    let fallback: Vec<_> = candidates.iter().filter(applicable).filter(|c| c.route==q.route && c.start==q.start && (q.stop=="-" || c.stop==q.stop)).copied().collect();
    resolve(fallback.into_iter().map(|c|c.id), if position=="active" {"active-unique-fallback"} else {"previous-unique-fallback"})
}
fn matching<'a>(candidates: &[&Candidate<'a>], q: &Query<'_>) -> Match<'a> {
    if q.trip=="incomplete" {return ("unmatched",None);}
    // All queries have explicit dates. Applicable temporal distances are 0.
    if let Some(r)=within(candidates,q,"active") {return r;}
    if let Some(r)=within(candidates,q,"previous") {return r;}
    if (q.route!="-" && !q.route.starts_with("10")) || q.trip=="national" {("non-madrid",None)}
    else {("unmatched",None)}
}
fn main() {
    let args:Vec<_>=env::args().collect();
    let init=Instant::now();
    let source=fs::read_to_string(&args[1]).expect("fixture");
    let mut candidates=Vec::new();
    let mut queries=Vec::new();
    for line in source.lines() {
        let f:Vec<_>=line.split('\t').collect();
        match f[0] {
            "C"=>candidates.push(Candidate{id:f[1],position:f[2],trip:f[3],route:f[4],start:f[5],date:f[6],stop:f[7]}),
            "Q"=>queries.push(Query{trip:f[1],route:f[2],start:f[3],date:f[4],stop:f[5]}),
            _=>panic!("invalid fixture"),
        }
    }
    let all:Vec<_>=candidates.iter().collect();
    let mut trips:HashMap<&str,Vec<&Candidate>>=HashMap::new();
    let mut fallbacks:HashMap<(&str,&str),Vec<&Candidate>>=HashMap::new();
    let indexed=args[2]=="indexed";
    if indexed {
        for c in &candidates {
            trips.entry(c.trip).or_default().push(c);
            fallbacks.entry((c.route,c.start)).or_default().push(c);
        }
    }
    let lookup=|q:&Query| {
        if indexed {
            let mut selected=Vec::new();
            let mut seen=HashSet::new();
            for c in trips.get(q.trip).into_iter().flatten().chain(fallbacks.get(&(q.route,q.start)).into_iter().flatten()) {
                if seen.insert(c.id) {selected.push(*c);}
            }
            matching(&selected,q)
        } else {matching(&all,q)}
    };
    let setup_ms=init.elapsed().as_secs_f64()*1000.0;
    let results:Vec<_>=queries.iter().map(|q| {let (d,id)=lookup(q);format!("{}:{}",d,id.unwrap_or(""))}).collect();
    let mut checksum=0usize;
    let started=Instant::now();
    for _ in 0..12 {
        for q in &queries {
            let (d,id)=std::hint::black_box(lookup(std::hint::black_box(q)));
            checksum+=std::hint::black_box(format!("{}:{}",d,id.unwrap_or(""))).len();
        }
    }
    let match_ms=started.elapsed().as_secs_f64()*1000.0;
    // Fixture IDs and disposition labels contain only safe ASCII characters.
    let encoded=results.iter().map(|s|format!("\"{}\"",s)).collect::<Vec<_>>().join(",");
    println!("{{\"setupMs\":{},\"matchMs\":{},\"checksum\":{},\"results\":[{}]}}",setup_ms,match_ms,checksum,encoded);
}
