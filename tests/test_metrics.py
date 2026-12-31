import unittest
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch

import app as imc


class MetricTests(unittest.TestCase):
    def setUp(self):
        imc.reset_counters()

    def test_speed_mib_per_second(self):
        self.assertEqual(imc.calculate_speed(5 * imc.MIB, imc.MIB, 2), 2.0)
        self.assertEqual(imc.calculate_speed(imc.MIB, imc.MIB, 2), 0.0)

    def test_speed_invalid_delta(self):
        self.assertIsNone(imc.calculate_speed(5, 10, 1))
        self.assertIsNone(imc.calculate_speed(10, 5, 0))

    def test_disk_missing_counters_reset_baseline(self):
        first = NS(read_bytes=imc.MIB, write_bytes=0)
        second = NS(read_bytes=3 * imc.MIB, write_bytes=0)
        with patch.object(imc.psutil, "disk_io_counters",
                          side_effect=[first, second, None, second]), patch.object(
                              imc.time, "monotonic", side_effect=[1, 3, 4, 5]):
            self.assertIsNone(imc.get_disk_speed()["read_speed"])
            self.assertEqual(imc.get_disk_speed()["read_speed"], 1.0)
            self.assertIsNone(imc.get_disk_speed()["read_speed"])
            self.assertIsNone(imc.get_disk_speed()["read_speed"])

    def test_network_reset_not_zero(self):
        first = NS(bytes_recv=imc.MIB, bytes_sent=imc.MIB)
        second = NS(bytes_recv=0, bytes_sent=imc.MIB)
        with patch.object(imc.psutil, "net_io_counters", side_effect=[first, second]), patch.object(
                imc.time, "monotonic", side_effect=[1, 2]):
            self.assertIsNone(imc.get_network_speed()["download"])
            sample = imc.get_network_speed()
            self.assertIsNone(sample["download"])
            self.assertEqual(sample["upload"], 0)

    def test_system_initial_cpu_unknown(self):
        memory = NS(percent=50, total=2 * imc.GIB, used=imc.GIB, available=imc.GIB)
        with patch.object(imc.psutil, "cpu_percent", side_effect=[0, [0, 0], 25, [0, 50]]), \
                patch.object(imc.psutil, "virtual_memory", return_value=memory), \
                patch.object(imc, "get_swap_info", return_value={}), \
                patch.object(imc, "get_disk_speed", return_value={"read_speed": None, "write_speed": None}), \
                patch.object(imc, "get_network_speed", return_value={"download": None, "upload": None}), \
                patch.object(imc, "get_memory_pressure", return_value="UNKNOWN"):
            first, second = imc.collect_system_info(), imc.collect_system_info()
        self.assertIsNone(first["cpu"])
        self.assertEqual(first["cores"], [None, None])
        self.assertEqual(second["cpu"], 25)

    def test_process_cpu_and_pid_reuse(self):
        proc = Mock()
        proc.info = {"pid": 123, "name": "demo", "create_time": 1.0,
                     "memory_info": NS(rss=imc.MIB), "memory_percent": 1}
        proc.cpu_times.side_effect = [NS(user=1, system=0),
                                      NS(user=4, system=0),
                                      NS(user=0, system=0)]
        with patch.object(imc.psutil, "process_iter", return_value=[proc]), \
                patch.object(imc.psutil, "Process", side_effect=lambda _: NS(
                    create_time=lambda: proc.info["create_time"])), \
                patch.object(imc.time, "monotonic", side_effect=[1, 3, 5]):
            self.assertIsNone(imc.collect_processes()[0]["cpu"])
            self.assertEqual(imc.collect_processes()[0]["cpu"], 150)
            proc.info["create_time"] = 2.0
            self.assertIsNone(imc.collect_processes()[0]["cpu"])
