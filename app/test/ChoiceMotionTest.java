package os.vipa.life;

public class ChoiceMotionTest {
    public static void main(String[] args) {
        ChoiceMotion motion = new ChoiceMotion();
        motion.reset(0);
        assert motion.move(10, 8, 18) == 0;
        assert motion.move(30, 10, 18) == 1;
        for (int ms = 40; ms < 1500; ms += 10)
            assert motion.move(ms, 30, 18) == 0;
        assert motion.move(1700, -20, 18) == -1;
        assert motion.key(1710, -1) == 0;
        assert motion.key(2050, 1) == 1;
        assert motion.move(2060, 40, 18) == 0;
        motion.reset(2070);
        assert motion.key(2080, 1) == 1;
        assert motion.key(2180, 1) == 0;
        assert motion.key(2400, 1) == 1;
    }
}
