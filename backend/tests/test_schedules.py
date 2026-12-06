import pytest

API = "/api/v1"


@pytest.fixture
def owner(api):
    o = api.signup()
    o["zone_id"] = api.first_zone_id(o["headers"])
    return o


@pytest.mark.parametrize("start_time", ["00:00", "09:05", "23:59"])
def test_valid_start_times(client, owner, start_time):
    res = client.post(f"{API}/zones/{owner['zone_id']}/schedules", headers=owner["headers"], json={"start_time": start_time})
    assert res.status_code == 201, res.text
    assert res.json()["start_time"] == start_time


@pytest.mark.parametrize("start_time", ["24:00", "23:60", "9:00", "99:99", "12:5", "ab:cd", "12:00:00", ""])
def test_invalid_start_times(client, owner, start_time):
    res = client.post(f"{API}/zones/{owner['zone_id']}/schedules", headers=owner["headers"], json={"start_time": start_time})
    assert res.status_code == 422


@pytest.mark.parametrize("days", [[], [8], [-1], [1, 1], [0, 7], ["1"], [True], [1.5]])
def test_invalid_days(client, owner, days):
    res = client.post(
        f"{API}/zones/{owner['zone_id']}/schedules",
        headers=owner["headers"],
        json={"start_time": "10:00", "days_of_week": days},
    )
    assert res.status_code == 422


def test_days_are_sorted_and_accept_sunday_7(client, owner):
    res = client.post(
        f"{API}/zones/{owner['zone_id']}/schedules",
        headers=owner["headers"],
        json={"start_time": "10:00", "days_of_week": [7, 1, 3]},
    )
    assert res.status_code == 201
    assert res.json()["days_of_week"] == [1, 3, 7]

    legacy = client.post(
        f"{API}/zones/{owner['zone_id']}/schedules",
        headers=owner["headers"],
        json={"start_time": "11:00", "days_of_week": [6, 0, 3]},
    )
    assert legacy.status_code == 201
    assert legacy.json()["days_of_week"] == [0, 3, 6]


def test_schedule_crud(client, api, owner):
    base = f"{API}/zones/{owner['zone_id']}/schedules"
    h = owner["headers"]
    created = client.post(
        base,
        headers=h,
        json={"start_time": "13:00", "days_of_week": [1, 3], "space_mode": "deep_sea", "masking_level": 80},
    ).json()
    sid = created["id"]
    assert len(client.get(base, headers=h).json()) == 2  # default + new

    patched = client.patch(f"{base}/{sid}", headers=h, json={"start_time": "14:30", "is_active": False})
    assert patched.status_code == 200
    body = patched.json()
    assert body["start_time"] == "14:30"
    assert body["is_active"] is False
    assert body["days_of_week"] == [1, 3]
    assert body["space_mode"] == "deep_sea"

    assert client.patch(f"{base}/{sid}", headers=h, json={"start_time": "25:00"}).status_code == 422
    assert client.patch(f"{base}/{sid}", headers=h, json={"days_of_week": []}).status_code == 422
    assert client.patch(f"{base}/{sid}", headers=h, json={"masking_level": 101}).status_code == 422
    # explicit null is ignored instead of violating NOT NULL
    assert client.patch(f"{base}/{sid}", headers=h, json={"start_time": None}).json()["start_time"] == "14:30"

    zone_view = api.zones(h)[0]
    assert any(s["id"] == sid for s in zone_view["schedules"])

    assert client.patch(f"{base}/does-not-exist", headers=h, json={"is_active": True}).status_code == 404
    assert client.delete(f"{base}/{sid}", headers=h).status_code == 204
    assert client.delete(f"{base}/{sid}", headers=h).status_code == 404
    assert len(client.get(base, headers=h).json()) == 1


def test_schedules_gated_on_solo_and_stripped(client, api, owner):
    base = f"{API}/zones/{owner['zone_id']}/schedules"
    h = owner["headers"]
    sid = client.get(base, headers=h).json()[0]["id"]
    reg = api.paired_kiosk(h, owner["zone_id"])

    assert api.issue_key(h, plan_tier="solo").status_code == 200
    assert client.post(base, headers=h, json={"start_time": "10:00"}).status_code == 403
    assert client.patch(f"{base}/{sid}", headers=h, json={"start_time": "10:00"}).status_code == 403

    # Stored schedules are ignored in zone views and kiosk bootstrap
    assert api.zones(h)[0]["schedules"] == []
    boot = client.get(f"{API}/kiosks/me/bootstrap", headers={"X-Device-Token": reg["device_token"]}).json()
    assert boot["schedules"] == []
    assert boot["zone"]["schedules"] == []

    # Raw list + delete still available for cleanup
    assert len(client.get(base, headers=h).json()) == 1
    assert client.delete(f"{base}/{sid}", headers=h).status_code == 204
