"""Small message projections shared by archive pages and packet inspection."""

from .native_locations import denm_times, denm_valid_until


def message_summary(row, references):
    """Project decoded metadata without opening the original frame."""
    if row["message_type"] == "MAPEM":
        summaries = [dict(ref) for ref in references if ref["kind"] == "intersection" and "lane_count" in ref]
        return {"mapem": summaries} if summaries else {}
    refs = {ref["kind"]: ref for ref in references}
    if row["message_type"] == "IVIM" and (ivi := refs.get("ivim")):
        return {"ivim": ivi}
    if row["message_type"] == "CAM":
        heading = refs.get("cam_heading", {}).get("degrees")
        if heading is not None and not 0 <= heading < 360:
            heading = None
        motion = refs.get("cam_motion", {})
        cam = {
            "heading_deg": heading,
            "speed_cms": motion.get("speed_cms"),
            "drive_direction": motion.get("drive_direction"),
        }
        if any(value is not None for value in cam.values()):
            return {"cam": cam}
    if row["message_type"] == "DENM" and (action := refs.get("denm_action")):
        detected, updated = denm_times(row, action)
        return {"denm": {
            "cause_code": action.get("cause_code"),
            "subcause_code": action.get("subcause_code"),
            "origin": action.get("originating_station_id"),
            "sequence": action.get("sequence_number"),
            "termination": action.get("termination"),
            "detected_us": detected,
            "updated_us": updated,
            "validity_s": action.get("validity_duration"),
            "valid_until_us": denm_valid_until(action) if detected is not None else None,
        }}
    return {}
