import unittest

import numpy as np

from lead_sourcer import regions
from lead_sourcer.regions import RegionError, parse


def inside(spec, lon, lat, city="", state="", zip=""):
    a = lambda v: np.array([v], dtype=object)  # noqa: E731
    return bool(parse(spec).contains(np.array([lon]), np.array([lat]), a(city), a(state), a(zip))[0])


class Regions(unittest.TestCase):
    def test_every_metro_has_shapes(self):
        for metro in regions.metros():
            self.assertTrue(any(c in regions.counties() for c in metro["counties"]) or "PR" in metro["name"]
                            or metro["name"].endswith("AK"), metro["name"])

    def test_metro_crosses_state_lines(self):
        self.assertEqual(parse("metro:Memphis").label, "Memphis, TN-MS-AR")
        self.assertTrue(inside("metro:memphis, tn", -90.01, 34.98))  # Southaven, MS
        self.assertFalse(inside("metro:Memphis", -86.78, 36.16))  # Nashville

    def test_county(self):
        self.assertTrue(inside("county:Shelby, TN", -90.05, 35.15))
        self.assertFalse(inside("county:Shelby County, Tennessee", -90.01, 34.97))

    def test_county_with_a_hole_leaves_the_hole_out(self):
        # Independent cities in Virginia are cut out of the county around them.
        self.assertTrue(inside("county:Albemarle, VA", -78.60, 38.05))
        self.assertFalse(inside("county:Albemarle, VA", -78.48, 38.035))  # Charlottesville

    def test_city_spelling(self):
        self.assertTrue(inside("city:St. Louis, MO", 0, 0, "Saint Louis", "MO"))
        self.assertTrue(inside("city:Ft Worth, TX", 0, 0, "FORT WORTH", "TX"))
        self.assertFalse(inside("city:Memphis, TN", 0, 0, "Memphis", "TX"))

    def test_zip(self):
        self.assertTrue(inside("zip:38103, 38104", 0, 0, zip="38104-2020"))
        self.assertFalse(inside("zip:38103", 0, 0, zip="38105"))

    def test_every_state_reads_only_its_own_part_of_the_map(self):
        for code, _name in regions.STATES.values():
            self.assertTrue(parse(f"state:{code}").boxes, code)

    def test_unclear_regions_say_what_to_type(self):
        for spec in ("Memphis", "state:Tennesee", "county:Shelby", "county:Nowhere, TN", "metro:Atlantis",
                     "metro:Springfield", "zip:381", "near:Memphis", "city:Memphis"):
            with self.assertRaises(RegionError, msg=spec):
                parse(spec)

    def test_distance(self):
        miles = regions.miles_between(np.array([-86.7816]), np.array([36.1627]), -90.0490, 35.1495)[0]
        self.assertAlmostEqual(miles, 196, delta=2)


if __name__ == "__main__":
    unittest.main()
