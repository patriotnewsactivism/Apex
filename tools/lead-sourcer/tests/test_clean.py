import unittest

from lead_sourcer import clean


class Phones(unittest.TestCase):
    def test_every_way_of_writing_a_number_gives_the_same_one(self):
        for raw in ("(901) 266-4630", "901.266.4630", "+1 901 266 4630", "19012664630"):
            self.assertEqual(clean.clean_phone(raw), "+19012664630", raw)

    def test_numbers_that_cannot_be_a_us_business_are_refused(self):
        for raw in (None, "", "266-4630", "+44 20 7946 0958", "(901) 555-0123", "0000000000", "+1 416 967 1111",
                    "900-976-1234", "123-456-7890"):
            self.assertIsNone(clean.clean_phone(raw), raw)

    def test_toll_free_numbers_are_kept_and_recognised(self):
        self.assertEqual(clean.clean_phone("888-345-5112"), "+18883455112")
        self.assertTrue(clean.is_toll_free("+18883455112"))
        self.assertFalse(clean.is_toll_free("+19018883455"))


class Emails(unittest.TestCase):
    def test_an_address_at_the_business_or_a_free_mailbox_is_kept(self):
        self.assertEqual(clean.clean_email("Office@AcmePlumb.com ", "acmeplumb.com")[0], "office@acmeplumb.com")
        self.assertEqual(clean.clean_email("mailto:acme@gmail.com", "acmeplumb.com")[0], "acme@gmail.com")
        self.assertEqual(clean.clean_email("info@acmeplumb.com", None)[0], "info@acmeplumb.com")

    def test_someone_elses_address_is_refused(self):
        for raw in ("info@bbb.org", "you@example.com", "logo@2x.png", "noreply@acmeplumb.com", "sales@webagency.com",
                    "clerk@memphistn.gov", "a@b", "x@mail.yelp.com", "manager@mcdonalds.com"):
            self.assertIsNone(clean.clean_email(raw, "acmeplumb.com")[0], raw)


class Websites(unittest.TestCase):
    def test_host(self):
        self.assertEqual(clean.host_of("https://www.Acme-Plumb.com/contact?utm=1"), "acme-plumb.com")
        self.assertEqual(clean.host_of("acmeplumb.com"), "acmeplumb.com")
        for bad in (None, "", "not a site", "http://", "http://[bad"):
            self.assertIsNone(clean.host_of(bad), bad)

    def test_a_page_on_a_directory_is_not_a_website_but_a_site_builder_page_is(self):
        self.assertTrue(clean.is_platform("m.facebook.com"))
        self.assertTrue(clean.is_platform("wixsite.com"))
        self.assertFalse(clean.is_platform("acme.wixsite.com"))
        self.assertNotEqual(clean.site_domain("acme.wixsite.com"), clean.site_domain("other.wixsite.com"))
        # A maker's dealer page is one contractor's own page, not one firm with many offices.
        self.assertNotEqual(clean.site_domain("acme.ruudpropartner.com"), clean.site_domain("bolt.ruudpropartner.com"))

    def test_no_shared_host_is_also_counted_as_a_chain(self):
        shared, builders = clean._platforms()
        self.assertFalse((shared | builders) & set(clean.chains()))
        self.assertFalse(shared & builders)

    def test_chain_list_knows_franchises_and_not_local_shops(self):
        for chain in ("rotorooter.com", "mrrooter.com", "servpro.com"):
            self.assertTrue(clean.is_chain(chain), chain)
        for local in ("stewartplumbing.com", "smithsplumbingservice.com"):
            self.assertFalse(clean.is_chain(local), local)


def row(**changes) -> dict:
    base = {"id": "1", "name": "Acme Plumbing", "category": "plumbing", "alternates": None, "confidence": 0.92,
            "status": "open", "phones": ["+19012664630"], "websites": ["http://acmeplumb.com"], "emails": None,
            "socials": None, "brand": None, "street": "1 Main St", "city": "MEMPHIS", "state": "TN", "zip": "38103-1234",
            "lon": -90.0, "lat": 35.1, "datasets": ["meta"], "updated": "2026-12-07"}
    return base | changes


def lead(**changes):
    return clean.to_lead(row(**changes), "Plumbing", None, "r")


class Listings(unittest.TestCase):
    def test_a_good_listing(self):
        found, why = lead()
        self.assertEqual((why, found.grade, found.place, found.zip), ("kept", "A", "Memphis, TN", "38103"))

    def test_grades(self):
        self.assertEqual(lead(websites=None)[0].grade, "B")
        self.assertEqual(lead(status=None, confidence=0.8)[0].grade, "B")
        self.assertEqual(lead(status=None, confidence=0.4)[0].grade, "C")
        self.assertEqual(lead(phones=None, emails=["acme@gmail.com"])[0].grade, "C")

    def test_reasons_for_dropping(self):
        self.assertEqual(lead(status="permanently_closed")[1], "closed")
        self.assertEqual(lead(brand="Roto-Rooter")[1], "chain or franchise")
        self.assertEqual(lead(websites=["https://www.rotorooter.com/memphis"])[1], "chain or franchise")
        self.assertEqual(lead(phones=None)[1], "no usable phone or email")
        self.assertEqual(lead(websites=["https://memphistn.gov"])[1], "public body or school")
        self.assertEqual(lead(state=None)[1], "no town or state")

    def test_social_page_is_not_a_website(self):
        found, _ = lead(websites=["https://www.facebook.com/acme"])
        self.assertIsNone(found.website)
        self.assertEqual(found.facebook, "https://www.facebook.com/acme")


class Merging(unittest.TestCase):
    def merged(self, *rows):
        return clean.merge_duplicates([clean.to_lead(r, "Plumbing", None, "r")[0] for r in rows])

    def test_same_phone_website_or_name_in_zip_is_one_business(self):
        out, removed = self.merged(
            row(id="1", websites=None),
            row(id="2", phones=["9013001111"], street="2 Oak"),
            row(id="3", name="ACME Plumbing LLC", phones=["9013002222"], websites=None),
            row(id="4"),
        )
        self.assertEqual((len(out), removed), (1, 3))
        self.assertEqual(out[0].website, "acmeplumb.com")
        self.assertIn(("phone", "+19013002222"), out[0].keys)

    def test_different_businesses_stay_apart(self):
        out, _ = self.merged(row(id="1"), row(id="2", name="Best Drains", phones=["9013001111"], websites=None))
        self.assertEqual(len(out), 2)

    def test_a_gap_is_filled_from_the_other_listing_only_when_it_fits(self):
        out, _ = self.merged(row(id="1"), row(id="2", websites=None, confidence=0.5, emails=["info@other-firm.com"]))
        self.assertIsNone(out[0].email)
        out, _ = self.merged(row(id="1"), row(id="2", websites=None, confidence=0.5, emails=["info@acmeplumb.com"]))
        self.assertEqual(out[0].email, "info@acmeplumb.com")


if __name__ == "__main__":
    unittest.main()
