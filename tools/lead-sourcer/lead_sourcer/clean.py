"""Turn raw listings into leads worth contacting, and say why the rest were dropped."""

from __future__ import annotations

import gzip
import json
import re
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlsplit

import phonenumbers

DATA = Path(__file__).parent / "data"

FREE_MAIL = {
    "gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "aol.com", "icloud.com", "msn.com", "live.com",
    "comcast.net", "att.net", "sbcglobal.net", "bellsouth.net", "verizon.net", "cox.net", "charter.net", "me.com",
    "mac.com", "ymail.com", "protonmail.com", "proton.me", "earthlink.net", "frontier.com", "windstream.net",
    "centurylink.net", "optonline.net", "roadrunner.com", "juno.com", "mail.com", "gmx.com", "zoho.com",
    "rocketmail.com", "netzero.net", "embarqmail.com", "tds.net", "suddenlink.net", "ptd.net", "swbell.net",
}
# Addresses on these belong to a directory, a site builder or a sample page, never to the business.
JUNK_MAIL = {
    "example.com", "domain.com", "email.com", "yourdomain.com", "company.com", "mysite.com", "test.com",
    "bbb.org", "yelp.com", "facebook.com", "google.com", "sentry.io", "wixpress.com", "godaddy.com",
    "squarespace.com", "wordpress.com", "angi.com", "homeadvisor.com", "thumbtack.com", "yellowpages.com",
    "mapquest.com", "foursquare.com", "chamberofcommerce.com", "manta.com", "nextdoor.com", "houzz.com",
}
JUNK_MAILBOX = re.compile(r"^(no-?reply|do-?not-?reply|postmaster|mailer-daemon|abuse|user|your-?name|name|email|test|example)$")
EMAIL = re.compile(r"^[a-z0-9][a-z0-9._%+'-]{0,63}@(?:[a-z0-9](?:[a-z0-9-]{0,62})\.)+[a-z]{2,24}$")
FILE_ENDING = re.compile(r"\.(png|jpe?g|gif|webp|svg|css|js)$")
COMPANY_WORDS = re.compile(r"\b(llc|inc|incorporated|co|corp|corporation|company|ltd|pllc|pc|pa|llp|lp|the)\b")
# These are public bodies and schools, not prospects.
PUBLIC_SITE = re.compile(r"\.(gov|mil|edu)$|\.k12\.[a-z]{2}\.us$|\.[a-z]{2}\.us$")
GRADES = "ABC"


@lru_cache(maxsize=1)
def _platforms() -> tuple[frozenset[str], frozenset[str]]:
    lists = json.loads((DATA / "platforms.json").read_text(encoding="utf-8"))
    return frozenset(lists["shared"]), frozenset(lists["builders"])


@lru_cache(maxsize=1)
def chains() -> dict[str, int]:
    """Websites that many separate US phone numbers list as their own, with how many.

    Built from the whole country by `refresh-chains`, so a franchise is spotted
    even when only one of its branches is in the region being sourced.
    """
    return json.loads(gzip.decompress((DATA / "chains.json.gz").read_bytes()))


def host_of(url: str | None) -> str | None:
    if not url:
        return None
    text = url.strip().lower()
    if "://" not in text:
        text = "http://" + text
    try:
        host = (urlsplit(text).hostname or "").rstrip(".")
    except ValueError:
        return None
    host = re.sub(r"^(www\d?|m)\.", "", host)
    return host if re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]+", host) else None


def base_domain(host: str) -> str:
    return ".".join(host.split(".")[-2:])


def is_platform(host: str) -> bool:
    """True when the address is a page on someone else's site, not the business's own."""
    shared, builders = _platforms()
    return base_domain(host) in shared or host in builders


def site_domain(host: str) -> str:
    """The part that identifies the owner: acme.com, or acme.wixsite.com on a site builder."""
    return host if base_domain(host) in _platforms()[1] else base_domain(host)


def is_chain(host: str) -> bool:
    return site_domain(host) in chains()


def clean_phone(raw: str | None) -> str | None:
    """A dialable US number as +1XXXXXXXXXX, or None."""
    if not raw:
        return None
    try:
        number = phonenumbers.parse(raw, "US")
    except phonenumbers.NumberParseException:
        return None
    if number.country_code != 1 or number.extension or not phonenumbers.is_valid_number(number):
        return None
    if phonenumbers.region_code_for_number(number) not in ("US", "PR", None) and not is_toll_free(raw):
        return None  # Canada and the Caribbean share +1
    digits = str(number.national_number)
    if digits[3:6] == "555" or len(set(digits)) <= 2 \
            or phonenumbers.number_type(number) == phonenumbers.PhoneNumberType.PREMIUM_RATE:
        return None
    return f"+1{digits}"


def is_toll_free(phone: str) -> bool:
    digits = re.sub(r"\D", "", phone)
    return digits[-10:-7] in {"800", "833", "844", "855", "866", "877", "888"}


def clean_email(raw: str | None, site: str | None) -> tuple[str | None, str | None]:
    """The address if it plausibly belongs to this business, else None and why."""
    email = (raw or "").strip().lower().removeprefix("mailto:").strip(" .,;<>")
    if not EMAIL.match(email) or ".." in email or FILE_ENDING.search(email):
        return None, "not an address"
    box, domain = email.rsplit("@", 1)
    if domain in JUNK_MAIL or base_domain(domain) in JUNK_MAIL or JUNK_MAILBOX.match(box):
        return None, "directory or placeholder address"
    if PUBLIC_SITE.search(domain):
        return None, "public body or school address"
    if domain in FREE_MAIL:
        return email, None
    if is_chain(domain) or is_platform(domain):
        return None, "address at a chain or platform"
    if site and site_domain(site) != site_domain(domain):
        return None, "different company's address"
    return email, None


def name_key(name: str) -> str:
    text = re.sub(r"[^a-z0-9 ]", " ", name.lower().replace("&", " and ").replace("'", ""))
    return re.sub(r"\s+", " ", COMPANY_WORDS.sub(" ", text)).strip()


@dataclass(slots=True)
class Lead:
    id: str
    company: str
    industry: str
    category: str
    phone: str | None
    website: str | None
    email: str | None
    street: str | None
    city: str
    state: str
    zip: str | None
    county: str | None
    lat: float
    lon: float
    facebook: str | None
    confidence: float
    confirmed_open: bool
    sources: list[str]
    updated: str | None
    release: str
    grade: str = "C"
    locations: int = 1
    notes: list[str] = field(default_factory=list)
    # Every phone, website, email and id of the listings merged into this lead.
    keys: list[tuple[str, str]] = field(default_factory=list, repr=False)

    @property
    def place(self) -> str:
        return f"{self.city}, {self.state}"

    def sort_key(self) -> tuple:
        return (self.grade, not self.email, -self.confidence, self.company.lower(), self.id)


def grade(lead: Lead) -> str:
    """A: seen open recently, with a phone and its own website. B: one of those is missing. C: thin evidence."""
    if lead.confirmed_open and lead.confidence >= 0.85 and lead.phone and lead.website:
        return "A"
    if lead.phone and (lead.confirmed_open and lead.confidence >= 0.7 or lead.website and lead.confidence >= 0.75):
        return "B"
    return "C"


def to_lead(row: dict, industry: str, blocked_words: re.Pattern | None, release: str,
            keep_chains: bool = False) -> tuple[Lead | None, str]:
    """One listing in, a lead or the reason it was dropped out."""
    name = re.sub(r"\s+", " ", row["name"] or "").strip()
    if len(name) < 2:
        return None, "no name"
    if row["status"] in ("permanently_closed", "temporarily_closed"):
        return None, "closed"
    if blocked_words and blocked_words.search(name.lower()):
        return None, "wrong kind of business"
    if not row["city"] or not row["state"]:
        return None, "no town or state"

    site, facebook, on_platform = None, None, False
    for url in row["websites"] or []:
        host = host_of(url)
        if not host:
            continue
        if is_platform(host):
            on_platform = True
        elif PUBLIC_SITE.search(host):
            return None, "public body or school"
        elif not site:
            site = host
    for url in [*(row["socials"] or []), *(row["websites"] or [])]:
        if "facebook.com/" in url.lower():
            facebook = url
            break
    chain = bool(row["brand"]) or bool(site and is_chain(site))
    if chain and not keep_chains:
        return None, "chain or franchise"

    phone = next((p for p in map(clean_phone, row["phones"] or []) if p), None)
    email, notes = None, []
    for raw in row["emails"] or []:
        good, why = clean_email(raw, site)
        if good:
            email = good
            break
        notes.append(f"dropped an email ({why})")
    if not phone and not email:
        return None, "no usable phone or email"
    if on_platform and not site:
        notes.append("only a social or directory page, no website of its own")
    if phone and is_toll_free(phone):
        notes.append("toll-free number")

    lead = Lead(
        id=row["id"], company=name, industry=industry, category=row["category"], phone=phone, website=site,
        email=email, street=row["street"], city=_town(row["city"]), state=row["state"], zip=(row["zip"] or "")[:5] or None,
        county=None, lat=round(row["lat"], 5), lon=round(row["lon"], 5), facebook=facebook,
        confidence=round(row["confidence"] or 0, 2), confirmed_open=row["status"] == "open",
        sources=row["datasets"] or [], updated=row["updated"], release=release, notes=list(dict.fromkeys(notes)),
    )
    lead.grade = grade(lead)
    return lead, "kept"


def _town(city: str) -> str:
    text = re.sub(r"\s+", " ", city.replace(",", " ")).strip()
    return text.title() if text.isupper() or text.islower() else text


def merge_duplicates(leads: list[Lead]) -> tuple[list[Lead], int]:
    """One lead per business.

    Listings are the same business when they share a phone, a website, an email,
    or a name within one ZIP code. The best listing is kept and gaps in it are
    filled from the others.
    """
    parent = list(range(len(leads)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    first: dict[tuple, int] = {}
    for i, lead in enumerate(leads):
        for key in identity_keys(lead):
            if key in first:
                a, b = find(first[key]), find(i)
                parent[max(a, b)] = min(a, b)
            else:
                first[key] = i
    groups: dict[int, list[Lead]] = {}
    for i, lead in enumerate(leads):
        groups.setdefault(find(i), []).append(lead)
    out = []
    for group in groups.values():
        group.sort(key=Lead.sort_key)
        best = group[0]
        best.locations = len({(x.street or x.id).lower() for x in group})
        for other in group[1:]:
            best.website = best.website or other.website
            best.facebook = best.facebook or other.facebook
            best.phone = best.phone or other.phone
            if not best.email and other.email:
                # Check again: the kept listing may have a website the address does not match.
                best.email = clean_email(other.email, best.website)[0]
        best.grade = grade(best)
        best.keys = list(dict.fromkeys(k for x in group for k in identity_keys(x)))
        out.append(best)
    out.sort(key=Lead.sort_key)
    return out, len(leads) - len(out)


def identity_keys(lead: Lead) -> list[tuple[str, str]]:
    keys = [("place", lead.id)]
    if lead.phone:
        keys.append(("phone", lead.phone))
    if lead.website:
        keys.append(("site", site_domain(lead.website)))
    if lead.email:
        keys.append(("email", lead.email))
    if lead.zip and name_key(lead.company):
        keys.append(("name", f"{name_key(lead.company)}|{lead.zip}"))
    return keys

