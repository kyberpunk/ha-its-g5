"""Project reported IVI content for the archive and packet inspector."""
from __future__ import annotations

from .native_locations import its_time_us

_STATUSES = {0: "new", 1: "update", 2: "cancellation", 3: "negation"}
_SPEED_UNITS = {0: "km/h", 1: "mph"}
_SCOPE_FIELDS = (
    "applicableLanes", "direction", "relevanceZoneIds", "detectionZoneIds", "driverAwarenessZoneIds",
)
_CONDITION_FIELDS = ("vehicleCharacteristics", "driverCharacteristics", "minimumAwarenessTime")


def _json_value(value):
    if isinstance(value, bytes):
        return value.hex()
    if isinstance(value, (tuple, list)):
        return [_json_value(item) for item in value]
    if isinstance(value, dict):
        return {key: _json_value(item) for key, item in value.items()}
    return value


def _bits(value):
    number, length = value
    return format(number, f"0{length}b")


def _speed_fields(attribute):
    result = {"unit_code": attribute["unit"]}
    unit = _SPEED_UNITS.get(attribute["unit"])
    if unit:
        result["unit"] = unit
    for field, key in (("speedLimitMin", "minimum"), ("speedLimitMax", "maximum")):
        if field in attribute:
            result[key] = attribute[field]
    return result


def _sign(entry, full):
    catalogue, value = entry["code"]
    interpreted = {"category": "sign"}
    speeds = []
    conditions = False
    if catalogue == "viennaConvention":
        conditions = bool(value.get("validity"))
        # Vienna Convention annex 1 sections C and D. Option 0 has no suffix.
        code = (value["roadSignClass"], value["roadSignCode"], value["vcOption"])
        unit = _SPEED_UNITS.get(value.get("unit"))
        if code in ((2, 14, 0), (3, 7, 0)) and unit and "value" in value:
            bound = "maximum" if code[0] == 2 else "minimum"
            interpreted = {"category": "speed", bound: value["value"], "unit": unit}
        elif code in ((2, 17, 2), (3, 8, 0)):
            interpreted = {"category": "end_speed"}
    elif catalogue in ("iso14823", "anyCatalogue"):
        attributes = value.get("attributes", ())
        conditions = any(choice != "spe" for choice, _ in attributes)
        speeds = [_speed_fields(attribute) for choice, attribute in attributes if choice == "spe"]
    if catalogue == "iso14823":
        pictogram = value["pictogramCode"]
        category = pictogram["pictogramCategoryCode"]
        regulatory = pictogram["serviceCategoryCode"] == ("trafficSignPictogram", "regulatory")
        code = (category["nature"], category["serialNumber"])
        limits = {
            (speed.get("minimum"), speed.get("maximum"), speed.get("unit")) for speed in speeds
        }
        if regulatory and code in ((6, 14), (6, 15)):
            interpreted = {"category": "end_speed"}
        elif regulatory and code in ((5, 57), (7, 95)) and len(limits) == 1:
            minimum, maximum, unit = next(iter(limits))
            expected_bound = maximum if code == (5, 57) else minimum
            if unit and expected_bound is not None and (
                minimum is None or maximum is None or minimum <= maximum
            ):
                interpreted = {
                    "category": "speed", "unit": unit,
                    **{key: number for key, number in (("minimum", minimum), ("maximum", maximum)) if number is not None},
                }
    if full:
        interpreted.update(catalogue=catalogue, code=_json_value(value), speed_attributes=speeds)
        if "layoutComponentId" in entry:
            interpreted["layoutComponentId"] = entry["layoutComponentId"]
    return interpreted, conditions


def _text(entry):
    return {**entry, "language": _bits(entry["language"])}


def _compact_scope(part):
    return {key: part[key][:8] if isinstance(part[key], list) else part[key]
            for key in _SCOPE_FIELDS if key in part}


def project_ivim(message, *, full, position):
    """Return one bounded summary, all valid reference positions, and optional detail."""
    management = message["mandatory"]
    provider = management["serviceProviderId"]
    status_code = management["iviStatus"]
    summary = {
        "kind": "ivim", "country": _bits(provider["countryCode"]),
        "provider": provider["providerIdentifier"], "ivi_id": management["iviIdentificationNumber"],
        "status": _STATUSES.get(status_code, "unknown"), "status_code": status_code,
    }
    for field, key in (("timeStamp", "timestamp"), ("validFrom", "valid_from"), ("validTo", "valid_to")):
        if field in management:
            raw = management[field]
            summary[key] = raw
            converted = its_time_us(raw)
            if converted is not None:
                summary[f"{key}_us"] = converted
    locations, containers, items = [], [], []
    speed_values, speed_lanes = set(), set()
    for index, (choice, value) in enumerate(message.get("optional", ())):
        path = f"facilities.ivi.optional.{index}.{choice}"
        container = {"type": choice, "tree_path": path}
        if choice == "glc":
            location = position(value["referencePosition"], "latitude", "longitude", "ivi_reference", index=index)
            if location is not None:
                locations.append(location)
        if choice in ("giv", "tc"):
            parts = []
            for part_index, part in enumerate(value):
                scope = _compact_scope(part)
                conditions = any(key in part for key in _CONDITION_FIELDS) or any(
                    key.startswith("_ext_") for key in part
                )
                signs = []
                for entry in part.get("roadSignCodes", ()):
                    sign, sign_conditions = _sign(entry, full)
                    compact = {key: sign[key] for key in ("category", "unit", "minimum", "maximum") if key in sign}
                    items.append({**scope, **compact, "conditions": conditions or sign_conditions})
                    if sign["category"] == "speed":
                        speed_values.add((sign.get("minimum"), sign.get("maximum"), sign["unit"]))
                        speed_lanes.add(tuple(sorted(set(part.get("applicableLanes", ())))))
                    if full:
                        signs.append({**sign, "conditions": conditions or sign_conditions})
                if "laneStatus" in part:
                    items.append({**scope, "category": "lane", "laneStatus": part["laneStatus"],
                                  "conditions": conditions})
                texts = part.get("extraText", ()) if choice == "giv" else part.get("text", ())
                preview = next((entry["textContent"][:140].strip() for entry in texts
                                if entry["textContent"].strip()), "")
                if preview:
                    items.append({**scope, "category": "text", "text": preview, "conditions": conditions})
                if full:
                    parts.append({
                        **{key: _json_value(part[key]) for key in (*_SCOPE_FIELDS, *_CONDITION_FIELDS,
                            "iviType", "iviPurpose", "laneStatus") if key in part},
                        "signs": signs, "text": [_text(entry) for entry in texts], "conditions": conditions,
                        "tree_path": f"{path}.{part_index}",
                    })
            if full:
                container["parts"] = parts
        if full:
            containers.append(container)
    if status_code not in (2, 3) and items:
        priority = {"speed": 0, "end_speed": 1, "lane": 2, "text": 3, "sign": 4}
        summary["item"] = min(items, key=lambda item: priority[item["category"]])
        summary["additional_count"] = len(items) - 1
        if len(speed_values) > 1:
            summary.update(conflicting_speeds=True, speeds_vary_by_lane=len(speed_lanes) > 1)
    detail = {**summary, "locations": locations, "containers": containers} if full else None
    return summary, locations, detail
