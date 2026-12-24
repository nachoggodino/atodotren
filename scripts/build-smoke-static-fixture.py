"""Build the isolated Compose fixture without changing the checked-in GTFS archive."""
import csv
import io
import sys
from datetime import datetime
from zipfile import ZipFile
from zoneinfo import ZoneInfo


def build_fixture(source, target, service_date):
    datetime.strptime(service_date, "%Y%m%d")
    # The fake server emits live vehicle timestamps. Shift the 23:59:59
    # first arrival into the current Madrid hour, preserving all stop intervals.
    hours_earlier = 23 - datetime.now(ZoneInfo("Europe/Madrid")).hour
    with ZipFile(source) as original, ZipFile(target, "w") as fixture:
        for entry in original.infolist():
            data = original.read(entry.filename)
            if entry.filename in ("calendar.txt", "stop_times.txt"):
                reader = csv.DictReader(io.StringIO(data.decode("utf-8")))
                output = io.StringIO(newline="")
                writer = csv.DictWriter(output, fieldnames=reader.fieldnames, lineterminator="\n")
                writer.writeheader()
                for row in reader:
                    if entry.filename == "calendar.txt":
                        # Only the smoke fixture runs daily, including weekends and future years.
                        row.update({day: "1" for day in (
                            "monday", "tuesday", "wednesday", "thursday",
                            "friday", "saturday", "sunday",
                        )})
                        row.update(start_date=service_date, end_date=service_date)
                    elif row["trip_id"] == "10TRIP-A":
                        for column in ("arrival_time", "departure_time"):
                            hour, rest = row[column].split(":", 1)
                            row[column] = f"{int(hour) - hours_earlier:02d}:{rest}"
                    writer.writerow(row)
                data = output.getvalue().encode("utf-8")
            fixture.writestr(entry, data)


if __name__ == "__main__":
    build_fixture(*sys.argv[1:])
